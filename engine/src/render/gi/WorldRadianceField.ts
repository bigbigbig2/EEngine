import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PipelineCompilationPriority,PipelineCompilationQueue,lazyPipelineShaderModule } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting,ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import { VSM_PROJECTION_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import { GI_WORLD_ENVIRONMENT_BINDINGS } from "../../shaders/gi/gi_world_environment.js";
import {
 WRF_CASCADES,WRF_CASCADE_VOXELS,WRF_DIM_X,WRF_DIM_Y,WRF_DIM_Z,WRF_FACES,WRF_MAX_ACTIVE_FACES,
 WRF_OCC_ARENA_WORDS,WRF_PARAMS_BYTES,WRF_TOTAL_COARSE_WORDS,WRF_TOTAL_MASK,WRF_TOTAL_VOXELS,WRF_VOXEL_SIZES,
 WRF_SOURCE_ARENA_WORDS,WRF_NATIVE_SOURCE_CAPACITY,WRF_SOURCE_DIRTY_BYTES,WRF_SOURCE_DIRTY_MAX,WRF_SOURCE_FACE_OFFSET,
 wrfBuildMipsAndCompactWgsl,wrfClearRegionWgsl,wrfInjectDirectWgsl,wrfInjectGbufWgsl,
 wrfPropagateBounceWgsl,wrfVoxelizeWgsl,wrfSourceLifecycleWgsl,wrfSourceCleanFacesWgsl,wrfSourceRayGeometryWgsl,wrfSourceNativeEventsWgsl,
} from "../../shaders/gi/world_radiance_field.js";
import type {GiDirtyBox} from "./GiDynamicClassifier.js";
import type {GiLightGridResources} from "./GiLightGrid.js";
import type {GiSceneQuery} from "./GiSceneQuery.js";
import type {GiSceneMaterials} from "./GiSceneMaterials.js";
import {GI_SCENE_RAY_BYTES,GI_SCENE_HIT_BYTES} from "../../shaders/gi/gi_scene_query.js";
import {GI_SCENE_MATERIAL_BYTES} from "../../shaders/gi/gi_scene_material.js";

export interface WrfStepInput {
 readonly query:GiSceneQuery;
 readonly actualMaterials?:GiSceneMaterials;
 readonly acquireMaterialFeedback?:(command:GPUCommandContext)=>GPUBuffer|undefined;
 readonly materialContentEpoch?:number;
 readonly referenceCamera:readonly [number,number,number];
 readonly referenceForward?:readonly [number,number,number];
 readonly sunDirection:readonly [number,number,number];
 readonly sunIrradiance:readonly [number,number,number];
 readonly physical:PhysicalEnvironmentView|null;
 readonly authoredEnvironment:GPUTextureView|null;
 readonly lightGrid:GiLightGridResources;
 readonly lightCount:number;
 readonly frameIndex:number;
 readonly forceRevoxelize:boolean;
 readonly dirtyGeometryBounds?:readonly GiDirtyBox[];
 readonly directLightDirtyBounds?:readonly GiDirtyBox[];
 readonly forceDirectRefresh?:boolean;
 readonly forceMaterialRefresh?:boolean;
 readonly forceBootstrap:boolean;
 readonly hasSceneChange?:boolean;
 readonly sunCsm?:{readonly constants:GPUBuffer;readonly atlasView:GPUTextureView;readonly compareSampler:GPUSampler};
 readonly gbuf?:{readonly camera:GPUBuffer;readonly depth:GPUTexture;readonly rt0:GPUTexture;readonly rt2:GPUTexture;
  readonly identity?:GPUTexture;readonly primaryIncident?:GPUTexture;readonly closurePool?:GPUBuffer;
  readonly width:number;readonly height:number;readonly frameIndex:number};
}

export interface WrfRegion {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}
const WRF_FULL_REGION: WrfRegion = { min: [0, 0, 0], max: [WRF_DIM_X, WRF_DIM_Y, WRF_DIM_Z] };

/** Union of the actual old/new geometry boxes clipped to this cascade.
 * Two voxels cover the conservative stamp neighborhood; not the light influence radius.
 * Missing/invalid bounds trigger full refresh, never an invisible drop.
 */
export function wrfDirtyRegion(
  origin: readonly [number, number, number], voxelSize: number,
  bounds: readonly Pick<GiDirtyBox, "min" | "max">[]
): WrfRegion | null {
  if (!bounds.length || !origin.every(Number.isFinite)) return WRF_FULL_REGION;
  const dim = WRF_FULL_REGION.max;
  const lo: [number, number, number] = [...dim];
  const hi: [number, number, number] = [0, 0, 0];
  for (const box of bounds) {
    if (!box.min.every(Number.isFinite) || !box.max.every(Number.isFinite) ||
      box.min.some((v, i) => v > box.max[i]!)) return WRF_FULL_REGION;
    const min = [0, 1, 2].map(i => Math.max(0, Math.floor(box.min[i]! / voxelSize - origin[i]!) - 2));
    const max = [0, 1, 2].map(i => Math.min(dim[i]!, Math.floor(box.max[i]! / voxelSize - origin[i]!) + 3));
    if (min.some((v, i) => v >= max[i]!)) continue;
    for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i]!, min[i]!); hi[i] = Math.max(hi[i]!, max[i]!); }
  }
  return lo.some((v, i) => v >= hi[i]!) ? null : { min: lo, max: hi };
}
export function wrfRegionWork(region: WrfRegion): { voxels: number; rays: number } {
  const [x, y, z] = region.max.map((v, i) => v - region.min[i]!);
  return { voxels: x!*y!*z!, rays: 2*(x!*y!+y!*z!+x!*z!) };
}

export interface WrfReadResources {
 readonly params:GPUBuffer;
 readonly occArena:GPUBuffer;
 /** Single stable sparse source owner, directly read or atomically requested by actual consumers. */
 readonly surfaceArena:GPUBuffer;
}
type WrfMode="atlas"|"phys-fallback";
type Pipeline=GPUComputePipeline;
interface Shared {clear:Pipeline; voxel:Pipeline; mip1:Pipeline;mip2:Pipeline;compact:Pipeline;finalize:Pipeline;
  invalidate:Pipeline;prepare:Pipeline;cleanFaces:Pipeline;gbuf:Pipeline;classify:Pipeline;direct:Pipeline;ray:Pipeline;nativeCollect:Pipeline;nativeFinish:Pipeline;nativePublish:Pipeline; mipLayout:GPUBindGroupLayout;}
interface Wpo {voxel:Pipeline;ray:Pipeline;}
interface Resolve {resolve:Pipeline;publish:Pipeline;}
const sharedCache=new WeakMap<GPUDevice,Promise<Shared>>();const wpoCache=new WeakMap<GPUDevice,Promise<Wpo>>();const resolveCache=new WeakMap<GPUDevice,Map<WrfMode,Promise<Resolve>>>();
function compiler(device:GPUDevice,priority:PipelineCompilationPriority){
 const queue=PipelineCompilationQueue.forDevice(device);
 return (label:string,module:()=>GPUShaderModule,entryPoint:string,layout:"auto"|GPUPipelineLayout="auto")=>queue.run(()=>device.createComputePipelineAsync({label,layout,compute:{module:module(),entryPoint}}),label,priority);
}
function compileShared(device:GPUDevice,priority=PipelineCompilationPriority.Normal):Promise<Shared>{
 let pending=sharedCache.get(device);if(pending!==undefined)return pending;
 const run=compiler(device,priority);const module=(label:string,code:()=>string)=>lazyPipelineShaderModule(device,()=>({label,code:code()}));
 const clear=module("WRF/clear",wrfClearRegionWgsl),voxel=module("WRF/voxel",()=>wrfVoxelizeWgsl(false)),mips=module("WRF/mips",wrfBuildMipsAndCompactWgsl);
 const life=module("WRF/source lifecycle",wrfSourceLifecycleWgsl),clean=module("WRF/source dead faces",wrfSourceCleanFacesWgsl),gbuf=module("WRF/current raster source",wrfInjectGbufWgsl),direct=module("WRF/direct events",wrfInjectDirectWgsl),ray=module("WRF/source angular connection",()=>wrfSourceRayGeometryWgsl(false));
 const nativeEvents=module("WRF/source Native material events",wrfSourceNativeEventsWgsl);
 const mipLayout=device.createBindGroupLayout({label:"WRF/mipCompact",entries:[0,1,2].map(binding=>({binding,visibility:GPUShaderStage.COMPUTE,buffer:{type:"storage"}}))});
 const ml=device.createPipelineLayout({label:"WRF/mipCompact",bindGroupLayouts:[mipLayout]});
 pending=Promise.all([run("WRF/clear",clear,"wrf_clear_region"),run("WRF/voxel",voxel,"wrf_voxelize"),run("WRF/mip1",mips,"wrf_build_mip1",ml),run("WRF/mip2",mips,"wrf_build_mip2",ml),run("WRF/compact",mips,"wrf_compact_active",ml),run("WRF/finalize",mips,"wrf_finalize_active_args",ml),run("WRF/retire sources",life,"wrf_source_invalidate"),run("WRF/prepare source domain",life,"wrf_source_prepare"),run("WRF/clean dead faces",clean,"wrf_clean_faces"),run("WRF/primary source",gbuf,"wrf_inject_gbuf"),run("WRF/direct event classify",direct,"wrf_classify_direct"),run("WRF/direct event resolve",direct,"wrf_inject_direct"),run("WRF/actual source rays",ray,"wrf_source_ray_geometry"),run("WRF/Native event collect",nativeEvents,"wrf_native_collect"),run("WRF/Native event finalize",nativeEvents,"wrf_native_finish"),run("WRF/Native event publish",nativeEvents,"wrf_native_publish")]).then(([clear,voxel,mip1,mip2,compact,finalize,invalidate,prepare,cleanFaces,gbuf,classify,direct,ray,nativeCollect,nativeFinish,nativePublish])=>({clear,voxel,mip1,mip2,compact,finalize,invalidate,prepare,cleanFaces,gbuf,classify,direct,ray,nativeCollect,nativeFinish,nativePublish,mipLayout}));
 sharedCache.set(device,pending);void pending.catch(()=>sharedCache.delete(device));return pending;
}
function compileWpo(device:GPUDevice,priority=PipelineCompilationPriority.Normal):Promise<Wpo>{
 let p=wpoCache.get(device);if(p!==undefined)return p;const run=compiler(device,priority);
 const v=lazyPipelineShaderModule(device,()=>({label:"WRF/voxel wpo",code:wrfVoxelizeWgsl(true)}));const r=lazyPipelineShaderModule(device,()=>({label:"WRF/source rays wpo",code:wrfSourceRayGeometryWgsl(true)}));
 p=Promise.all([run("WRF/voxel wpo",v,"wrf_voxelize"),run("WRF/source rays wpo",r,"wrf_source_ray_geometry")]).then(([voxel,ray])=>({voxel,ray}));wpoCache.set(device,p);void p.catch(()=>wpoCache.delete(device));return p;
}
function compileResolve(device:GPUDevice,mode:WrfMode,priority=PipelineCompilationPriority.Normal):Promise<Resolve>{
 let map=resolveCache.get(device);if(map===undefined){map=new Map();resolveCache.set(device,map);}let p=map.get(mode);if(p!==undefined)return p;
 const run=compiler(device,priority);const m=lazyPipelineShaderModule(device,()=>({label:`WRF/source transport ${mode}`,code:wrfPropagateBounceWgsl(mode)}));
 p=Promise.all([run(`WRF/source resolve ${mode}`,m,"wrf_propagate_bounce"),run(`WRF/source publish ${mode}`,m,"wrf_publish_bounce")]).then(([resolve,publish])=>({resolve,publish}));map.set(mode,p);void p.catch(()=>map!.delete(mode));return p;
}
const ZERO_ACTIVE_ARGS=new Uint32Array([0,1,1,0,0,1,1,0]);
const be=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
/** Stable source slots are owned once, independent of moving camera receiver tiles and clipmap face addresses. */
export class WorldRadianceField {
 private readonly handles:ResourceHandle[]=[];private readonly bindGroups=new GpuBindGroupCache(128);
 private readonly paramsData=new ArrayBuffer(WRF_PARAMS_BYTES);private readonly paramsF32=new Float32Array(this.paramsData);private readonly paramsU32=new Uint32Array(this.paramsData);
 private readonly dirtyData=new ArrayBuffer(WRF_SOURCE_DIRTY_BYTES);private readonly dirtyF32=new Float32Array(this.dirtyData);private readonly dirtyU32=new Uint32Array(this.dirtyData);
 private readonly paramsBuf:GPUBuffer;private readonly dirtyBuf:GPUBuffer;private readonly occArenaBuf:GPUBuffer;private readonly surfaceArenaBuf:GPUBuffer;
 private readonly nativeRays:GPUBuffer;private readonly nativeHits:GPUBuffer;private readonly nativeOutput:GPUBuffer;private readonly nativeMap:GPUBuffer;private readonly nativeArgs:GPUBuffer;private readonly nativeDispatch:GPUBuffer;
 private nativeStatus="not-started";private boundAddressEpoch=-1;private boundMaterialEpoch=-1;
 private readonly activeVoxelsBuf:GPUBuffer;private readonly activeArgsBuf:GPUBuffer;private readonly sourceArgsBuf:GPUBuffer;
 private readonly linearSampler:GPUSampler;private readonly dummyEnvTex:GPUTexture;private readonly dummyEnvView:GPUTextureView;
 private readonly dummyCsmConstantsBuf:GPUBuffer;private readonly dummyCsmAtlasTex:GPUTexture;private readonly dummyCsmAtlasView:GPUTextureView;private readonly dummyCsmCompareSampler:GPUSampler;
 private shared:Shared|null=null;private wpo:Wpo|null=null;private wpoPending=false;
 private readonly resolves=new Map<WrfMode,Resolve>();private readonly resolvePending=new Set<WrfMode>();
 private readonly cascadeOriginVoxel:[number,number,number][]=[[NaN,NaN,NaN],[NaN,NaN,NaN],[NaN,NaN,NaN]];
 private lastCamera:readonly number[]=[];private boundQuery:GiSceneQuery|null=null;private sourceReset=true;private voxelizedOnce=false;private bootstrapped=false;private stopped=false;private stepsCount=0;private environmentVersion=0;private hadSunCsm=false;
 private lastGeometryRefresh={fullCascades:0,partialCascades:0,voxels:0,rayColumns:0};
 private constructor(private readonly device:GPUDevice,private readonly accounting?:ResourceAccounting){
  const rw=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  const alloc=(label:string,size:number,usage:GPUBufferUsageFlags)=>{const b=device.createBuffer({label,size,usage});if(accounting)this.handles.push(accounting.created({kind:"buffer",category:"resident",owner:"GI/WRF",label,bytes:size},b));return b;};
  this.paramsBuf=alloc("WRF/params",WRF_PARAMS_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
  this.dirtyBuf=alloc("WRF/actual source event bounds",WRF_SOURCE_DIRTY_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
  this.occArenaBuf=alloc("WRF/geometric occupancy",WRF_OCC_ARENA_WORDS*4,rw);
  this.surfaceArenaBuf=alloc("WRF/sparse actual source arena",WRF_SOURCE_ARENA_WORDS*4,rw);
  this.activeVoxelsBuf=alloc("WRF/active geometry faces",(WRF_MAX_ACTIVE_FACES+1)*4,rw);
  this.activeArgsBuf=alloc("WRF/geometric face args",32,rw|GPUBufferUsage.INDIRECT);
  this.sourceArgsBuf=alloc("WRF/live source highwater args",32,rw|GPUBufferUsage.INDIRECT);
  this.nativeRays=alloc("WRF/Native source sample directions",WRF_NATIVE_SOURCE_CAPACITY*GI_SCENE_RAY_BYTES,rw);
  this.nativeHits=alloc("WRF/Native source actual hit witness",WRF_NATIVE_SOURCE_CAPACITY*GI_SCENE_HIT_BYTES,rw);
  this.nativeOutput=alloc("WRF/Native source ordinary closure capture",WRF_NATIVE_SOURCE_CAPACITY*GI_SCENE_MATERIAL_BYTES*3,rw);
  this.nativeMap=alloc("WRF/Native source lifecycle tokens",WRF_NATIVE_SOURCE_CAPACITY*8,rw);
  this.nativeArgs=alloc("WRF/Native source actual batch counters",48,rw);
  this.nativeDispatch=alloc("WRF/Native source actual indirect domain",48,rw|GPUBufferUsage.INDIRECT);
  this.linearSampler=device.createSampler({label:"WRF/envLinear",magFilter:"linear",minFilter:"linear",addressModeU:"clamp-to-edge",addressModeV:"clamp-to-edge"});
  this.dummyEnvTex=device.createTexture({label:"WRF/dummyEnv",size:[1,1],format:"rgba16float",usage:GPUTextureUsage.TEXTURE_BINDING});this.dummyEnvView=this.dummyEnvTex.createView();
  this.dummyCsmConstantsBuf=alloc("WRF/dummySunCsmConstants",VSM_PROJECTION_CONSTANT_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
  this.dummyCsmAtlasTex=device.createTexture({label:"WRF/dummySunCsmAtlas",size:[1,1],format:"depth32float",usage:GPUTextureUsage.TEXTURE_BINDING});this.dummyCsmAtlasView=this.dummyCsmAtlasTex.createView({aspect:"depth-only"});
  this.dummyCsmCompareSampler=device.createSampler({label:"WRF/dummySunCsmCompare",magFilter:"linear",minFilter:"linear",compare:"greater-equal"});
  if(accounting)this.handles.push(accounting.created({kind:"texture",category:"resident",owner:"GI/WRF",label:"WRF/dummyEnv",bytes:8},this.dummyEnvTex),accounting.created({kind:"texture",category:"resident",owner:"GI/WRF",label:"WRF/dummySunCsmAtlas",bytes:4},this.dummyCsmAtlasTex));
 }
 static prewarm(device:GPUDevice,_physical:boolean,priority=PipelineCompilationPriority.Background):Promise<void>{return Promise.all([compileShared(device,priority),compileResolve(device,"atlas",priority)]).then(()=>undefined);}
 static async create(device:GPUDevice,accounting:ResourceAccounting|undefined,_initialPhysical:boolean,priority=PipelineCompilationPriority.Normal):Promise<WorldRadianceField>{const owner=new WorldRadianceField(device,accounting);const [p,r]=await Promise.all([compileShared(device,priority),compileResolve(device,"atlas",priority)]);owner.shared=p;owner.resolves.set("atlas",r);return owner;}
 ensureMode(physical:boolean,hasPhysicalIbl=true):void{const mode:WrfMode=physical&&!hasPhysicalIbl?"phys-fallback":"atlas";if(this.stopped||this.resolves.has(mode)||this.resolvePending.has(mode))return;this.resolvePending.add(mode);void compileResolve(this.device,mode).then(r=>{if(!this.stopped)this.resolves.set(mode,r);}).catch(()=>undefined).finally(()=>this.resolvePending.delete(mode));}
 isReadyFor(physical:boolean,hasPhysicalIbl=true):boolean{return !this.stopped&&this.shared!==null&&this.resolves.has(physical&&!hasPhysicalIbl?"phys-fallback":"atlas");}
 get ready():boolean{return !this.stopped&&this.shared!==null;}
 get geometryRefreshEvidence(){return {...this.lastGeometryRefresh};}
 get hasPublishedField():boolean{return this.ready&&this.voxelizedOnce&&this.bootstrapped;}
 get steps():number{return this.stepsCount;}
 get byteLength():number{return this.paramsBuf.size+this.dirtyBuf.size+this.occArenaBuf.size+this.surfaceArenaBuf.size+this.activeVoxelsBuf.size+this.activeArgsBuf.size+this.sourceArgsBuf.size+this.nativeRays.size+this.nativeHits.size+this.nativeOutput.size+this.nativeMap.size+this.nativeArgs.size+this.nativeDispatch.size;}
 /** Optional explicit post-frame diagnostic; no per-frame GPU readback. Words:
  * requested/selected/resolved/rejected, 64-thread args, invalidWitness,
  * 32-thread args, admitted capacity. */
 nativeSourceEvidence():Readonly<{buffer:GPUBuffer,status:string,capacity:number}>{return {buffer:this.nativeArgs,status:this.nativeStatus,capacity:WRF_NATIVE_SOURCE_CAPACITY};}
 get readResources():WrfReadResources{return {params:this.paramsBuf,occArena:this.occArenaBuf,surfaceArena:this.surfaceArenaBuf};}
 requestFullReset():void{this.sourceReset=true;this.voxelizedOnce=false;this.bootstrapped=false;this.hadSunCsm=false;for(const c of this.cascadeOriginVoxel)c.fill(NaN);}
 private writeParams(command:GPUCommandContext,input:WrfStepInput,c:number,screenRefresh:boolean,region?:WrfRegion):void{
  this.paramsF32.fill(0);for(let i=0;i<WRF_CASCADES;i++){const s=WRF_VOXEL_SIZES[i]!,q=this.cascadeOriginVoxel[i]!;this.paramsF32.set([q[0]*s,q[1]*s,q[2]*s,s],i*4);}
  const sun=input.sunIrradiance.some(x=>x>1e-5);this.paramsF32.set([...input.sunDirection,sun?1:0],12);this.paramsF32.set([...input.sunIrradiance,1],16);this.paramsF32.set([...input.referenceCamera,1],20);
  this.paramsU32.set([input.frameIndex>>>0,0,c>>>0,input.lightCount>>>0],24);this.paramsU32.set([input.gbuf?.width??0,input.gbuf?.height??0,input.gbuf?.frameIndex??0,1|(screenRefresh?2:0)],28);
  if(region){this.paramsU32.set(region.min,33);this.paramsU32.set(region.max,36);this.paramsU32[39]=1;}
  command.writeBuffer(this.paramsBuf,0,this.paramsData,0,WRF_PARAMS_BYTES);
 }
 private packDirty(command:GPUCommandContext,input:WrfStepInput,forceDirect:boolean,fullGeometry:boolean):void{
  this.dirtyF32.fill(0);const g=input.dirtyGeometryBounds??[],l=input.directLightDirtyBounds??[];
  const valid=(b:GiDirtyBox)=>b.min.every(Number.isFinite)&&b.max.every(Number.isFinite)&&b.min.every((v,i)=>v<=b.max[i]!);
  const geomValid=!fullGeometry&&g.length<=WRF_SOURCE_DIRTY_MAX&&g.every(valid);const lightValid=l.length<=WRF_SOURCE_DIRTY_MAX&&l.every(valid);
  this.dirtyU32.set([geomValid?g.length:0,lightValid?l.length:0,(forceDirect||!lightValid?1:0)|(!geomValid?4:0),input.frameIndex>>>0],0);
  if(geomValid)g.forEach((b,i)=>{this.dirtyF32.set([...b.min,0],4+i*8);this.dirtyF32.set([...b.max,0],8+i*8);});
  if(lightValid)l.forEach((b,i)=>{const at=4+WRF_SOURCE_DIRTY_MAX*8+i*8;this.dirtyF32.set([...b.min,Math.max(0,b.influenceRadius)],at);this.dirtyF32.set([...b.max,0],at+4);});
  command.writeBuffer(this.dirtyBuf,0,this.dirtyData,0,this.dirtyData.byteLength);
 }
 private group(p:Pipeline,g:number,entries:GPUBindGroupEntry[]):GPUBindGroup{return this.bindGroups.create(this.device,{layout:p.getBindGroupLayout(g),entries});}
 private dispatch(command:GPUCommandContext,scope:number,label:string,p:Pipeline,groups:readonly [number,GPUBindGroup][],count:number|GPUBuffer,offset=0):void{const pass=beginNativeComputePass(command,scope,{label});pass.setPipeline(p);for(const [i,b] of groups)pass.setBindGroup(i,b);if(typeof count==="number")pass.dispatchWorkgroups(count);else pass.dispatchWorkgroupsIndirect(count,offset);pass.end();}
 private currentPrimary(input:WrfStepInput):boolean{const g=input.gbuf;return !!g&&g.width>0&&g.height>0&&g.identity!==undefined&&g.primaryIncident!==undefined&&g.closurePool!==undefined&&g.identity.width===g.width&&g.identity.height===g.height&&g.primaryIncident.width===Math.ceil(g.width/2)&&g.primaryIncident.height===Math.ceil(g.height/2);}
 step(command:GPUCommandContext,input:WrfStepInput):boolean{
  const sh=this.shared;if(this.stopped||!sh)return false;const query=input.query;const physical=input.physical!==null,hasIbl=physical&&input.physical!.ibl!==null;const mode:WrfMode=physical&&!hasIbl?"phys-fallback":"atlas";const pr=this.resolves.get(mode);if(!pr){this.ensureMode(physical,hasIbl);return false;}
  if(!query.shadowInlineReady)return false;
  if(this.boundQuery!==query||this.boundAddressEpoch!==query.addressEpoch){this.boundQuery=query;this.boundAddressEpoch=query.addressEpoch;this.requestFullReset();}
  if(input.materialContentEpoch!==undefined&&this.boundMaterialEpoch!==input.materialContentEpoch){if(this.boundMaterialEpoch>=0)this.requestFullReset();this.boundMaterialEpoch=input.materialContentEpoch;}

  if(query.hasWindGeometry&&!this.wpo){if(!this.wpoPending){this.wpoPending=true;void compileWpo(this.device).then(p=>{if(!this.stopped)this.wpo=p;}).catch(()=>undefined).finally(()=>this.wpoPending=false);}return false;}
  const voxel=query.hasWindGeometry?this.wpo!.voxel:sh.voxel;const ray=query.hasWindGeometry?this.wpo!.ray:sh.ray;
  const invalidate=()=>{if(!this.stopped)this.requestFullReset();};command.observeSubmission({submitted:f=>{void f.catch(invalidate);},aborted:invalidate,failed:invalidate});
  let globalReset=this.sourceReset||input.forceRevoxelize||input.forceMaterialRefresh===true;
  const gb=input.dirtyGeometryBounds;if(gb!==undefined&&(!gb.length||gb.length>WRF_SOURCE_DIRTY_MAX||gb.some(b=>!b.min.every(Number.isFinite)||!b.max.every(Number.isFinite)||b.min.some((v,i)=>v>b.max[i]!))))globalReset=true;
  if(globalReset)this.requestFullReset();
  const fwd=input.referenceForward??[0,0,0],fl=Math.hypot(fwd[0],fwd[2]),fx=fl>1e-4?fwd[0]/fl:0,fz=fl>1e-4?fwd[2]/fl:0;
  const cam=[...input.referenceCamera,...fwd];const screenRefresh=cam.some((v,i)=>Math.abs(v-(this.lastCamera[i]??Infinity))>1e-5);this.lastCamera=cam;
  const regions:{c:number;region:WrfRegion;partial:boolean}[]=[];
  for(let c=0;c<WRF_CASCADES;c++){const s=WRF_VOXEL_SIZES[c]!,snap=c===1?12:c===2?8:4,p=this.cascadeOriginVoxel[c]!,bias=c===1?6:0;const center=[input.referenceCamera[0]+fx*bias,input.referenceCamera[1],input.referenceCamera[2]+fz*bias];const halves=[WRF_DIM_X>>1,WRF_DIM_Y>>1,WRF_DIM_Z>>1];
   const shift=!this.voxelizedOnce||center.some((v,i)=>!Number.isFinite(p[i])||Math.abs(v-(p[i]!+halves[i]!)*s)>0.85*snap*s);
   const local=gb!==undefined?wrfDirtyRegion(p,s,gb):null;if(!shift&&!local)continue;
   if(shift)for(let i=0;i<3;i++)p[i]=Math.round(center[i]!/(snap*s))*snap-halves[i]!;
   const region=shift?WRF_FULL_REGION:local!;regions.push({c,region,partial:wrfRegionWork(region).voxels<WRF_CASCADE_VOXELS});
  }
  const sunReady=!!input.sunCsm;const forceDirect=globalReset||input.forceBootstrap||input.forceDirectRefresh===true||(!this.hadSunCsm&&sunReady);this.hadSunCsm=sunReady;
  if(globalReset||input.forceBootstrap)this.environmentVersion=(this.environmentVersion+1)>>>0;
  this.packDirty(command,input,forceDirect,globalReset);
  this.writeParams(command,input,0,screenRefresh);
  if(globalReset){
   // Preserve monotonic lifecycle generation in header word2 across full resets; old handles cannot alias new sources.
   command.clearBuffer(this.surfaceArenaBuf,0,8);command.clearBuffer(this.surfaceArenaBuf,12,this.surfaceArenaBuf.size-12);command.clearBuffer(this.occArenaBuf);command.clearBuffer(this.activeVoxelsBuf);
   command.writeBuffer(this.activeArgsBuf,0,ZERO_ACTIVE_ARGS.buffer,ZERO_ACTIVE_ARGS.byteOffset,ZERO_ACTIVE_ARGS.byteLength);this.sourceReset=false;
  }
  const head=new Uint32Array([input.frameIndex>>>0,0,this.environmentVersion,0,0,0,0,0,0,0,query.addressEpoch>>>0,(input.materialContentEpoch??this.boundMaterialEpoch)>>>0]);command.writeBuffer(this.surfaceArenaBuf,24,head.buffer,0,head.byteLength);
  const surf=be(2,this.surfaceArenaBuf),par=be(0,this.paramsBuf),dirty=be(3,this.dirtyBuf),occ=be(1,this.occArenaBuf);
  const prepare=()=>this.dispatch(command,318,"WRF/source live domain",sh.prepare,[[0,this.group(sh.prepare,0,[surf,be(4,this.sourceArgsBuf)])]],1);
  prepare();
  if(!globalReset){
   this.dispatch(command,316,"WRF/retire actual dirty sources",sh.invalidate,[[0,this.group(sh.invalidate,0,[surf,dirty])]],this.sourceArgsBuf);
   this.dispatch(command,316,"WRF/retire dead face references",sh.cleanFaces,[[0,this.group(sh.cleanFaces,0,[par,occ,surf,be(4,this.activeVoxelsBuf)])]],this.activeArgsBuf);
  }
  this.lastGeometryRefresh={fullCascades:0,partialCascades:0,voxels:0,rayColumns:0};
  query.ensureTopLevelBuilt(command);
  if(regions.length){
   const vg1=query.encodeInlineCore8ShadowGroup(command,voxel.getBindGroupLayout(1),{smoothNormals:false});if(vg1===null){invalidate();return false;}
   const vg0=this.group(voxel,0,[par,occ,surf]);
   for(const {c,region,partial} of regions){const work=wrfRegionWork(region);if(partial){this.writeParams(command,input,c,screenRefresh,region);this.dispatch(command,316,`WRF/dirty geometry c${c}`,sh.clear,[[0,this.group(sh.clear,0,[par,occ,surf])]],Math.ceil(work.voxels/64));}
    else{command.clearBuffer(this.occArenaBuf,c*WRF_CASCADE_VOXELS*4,WRF_CASCADE_VOXELS*4);command.clearBuffer(this.surfaceArenaBuf,(WRF_SOURCE_FACE_OFFSET+c*WRF_CASCADE_VOXELS*WRF_FACES)*4,WRF_CASCADE_VOXELS*WRF_FACES*4);}
    this.writeParams(command,input,c,screenRefresh,partial?region:undefined);this.dispatch(command,316,`WRF/actual geometry columns c${c}`,voxel,[[0,vg0],[1,vg1]],Math.ceil(work.rays/64));this.lastGeometryRefresh[partial?"partialCascades":"fullCascades"]++;this.lastGeometryRefresh.voxels+=work.voxels;this.lastGeometryRefresh.rayColumns+=work.rays;
   }
   command.writeBuffer(this.activeArgsBuf,0,ZERO_ACTIVE_ARGS.buffer,ZERO_ACTIVE_ARGS.byteOffset,ZERO_ACTIVE_ARGS.byteLength);
   const mg=this.bindGroups.create(this.device,{layout:sh.mipLayout,entries:[be(0,this.occArenaBuf),be(1,this.activeVoxelsBuf),be(2,this.activeArgsBuf)]});
   const pass=beginNativeComputePass(command,316,{label:"WRF/geometric occupancy and faces"});pass.setBindGroup(0,mg);pass.setPipeline(sh.mip1);pass.dispatchWorkgroups(Math.ceil(WRF_TOTAL_MASK/64));pass.setPipeline(sh.mip2);pass.dispatchWorkgroups(Math.ceil(WRF_TOTAL_COARSE_WORDS/64));pass.setPipeline(sh.compact);pass.dispatchWorkgroups(Math.ceil(WRF_TOTAL_VOXELS/64));pass.setPipeline(sh.finalize);pass.dispatchWorkgroups(1);pass.end();this.voxelizedOnce=true;
   prepare(); // publish allocations made by this frame's actual geometry columns
  }
  this.writeParams(command,input,0,screenRefresh);
  this.dispatch(command,318,"WRF/classify local source light events",sh.classify,[[0,this.group(sh.classify,0,[par,surf,dirty])],[1,this.group(sh.classify,1,[be(0,input.lightGrid.uniform),be(1,input.lightGrid.records)])]],this.sourceArgsBuf);
  if(this.currentPrimary(input)){const g=input.gbuf!;this.dispatch(command,318,"WRF/current exact raster source events",sh.gbuf,[[0,this.group(sh.gbuf,0,[par,be(1,g.camera),{binding:2,resource:g.depth.createView({aspect:"depth-only"})},{binding:3,resource:g.rt0.createView()},{binding:4,resource:g.rt2.createView()},be(6,this.surfaceArenaBuf),{binding:9,resource:g.identity!.createView()},{binding:10,resource:g.primaryIncident!.createView()},be(11,g.closurePool!)])]],this.sourceArgsBuf);}
  this.encodeNativeBirth(command,input,sh);
  this.dispatch(command,318,"WRF/resolve dirty direct source events",sh.direct,[[0,this.group(sh.direct,0,[par,occ,surf])],[1,this.group(sh.direct,1,[be(0,input.lightGrid.uniform),be(1,input.lightGrid.records),be(2,input.lightGrid.gridData),be(3,input.sunCsm?.constants??this.dummyCsmConstantsBuf),{binding:4,resource:input.sunCsm?.atlasView??this.dummyCsmAtlasView},{binding:5,resource:input.sunCsm?.compareSampler??this.dummyCsmCompareSampler}])]],this.sourceArgsBuf);
  const rg1=query.encodeInlineCore8ShadowGroup(command,ray.getBindGroupLayout(1),{smoothNormals:false});if(rg1===null){invalidate();return false;}
  this.dispatch(command,318,"WRF/actual source angular geometry events",ray,[[0,this.group(ray,0,[surf,dirty])],[1,rg1]],this.sourceArgsBuf);
  const B=GI_WORLD_ENVIRONMENT_BINDINGS,envEntries:GPUBindGroupEntry[]=mode==="atlas"?[{binding:B.environment,resource:hasIbl?input.physical!.ibl!.views.specular:(input.authoredEnvironment??this.dummyEnvView)},{binding:B.atmosphereSampler,resource:this.linearSampler}]:[{binding:B.environment,resource:this.dummyEnvView},be(B.atmosphere,input.physical!.parameters),{binding:B.transmittance,resource:input.physical!.luts.views.transmittance},{binding:B.skyView,resource:input.physical!.luts.views.worldSkyView},{binding:B.atmosphereSampler,resource:input.physical!.luts.sampler}];
  this.dispatch(command,318,"WRF/resolve changed physical source connections",pr.resolve,[[0,this.group(pr.resolve,0,[surf])],[B.group,this.group(pr.resolve,B.group,envEntries)]],this.sourceArgsBuf);
  this.dispatch(command,318,"WRF/publish independent indirect source events",pr.publish,[[0,this.group(pr.publish,0,[surf])]],this.sourceArgsBuf);
  this.bootstrapped=true;this.stepsCount++;return true;
 }
 private encodeNativeBirth(command:GPUCommandContext,input:WrfStepInput,sh:Shared):void{
  const materials=input.actualMaterials,query=input.query;
  const cap=Math.min(WRF_NATIVE_SOURCE_CAPACITY,materials?.capacity??0);
  const args=new Uint32Array(12);args[11]=cap;
  command.writeBuffer(this.nativeArgs,0,args.buffer,0,args.byteLength);
  if(!materials?.valid||!materials.lease.isCurrent(command)||cap<1){this.nativeStatus="current Native full material lease unavailable";return;}
  if(!query.hitAttributesReady){this.nativeStatus="current post-hit attributes unavailable";return;}
  const feedback=materials.virtual?input.acquireMaterialFeedback?.(command):undefined;
  if(materials.virtual&&!feedback){this.nativeStatus="current Native VT feedback unavailable";return;}
  const meta=query.encodeCore8SourceMetaGroup(command,sh.nativeCollect.getBindGroupLayout(1));
  if(meta===null){this.nativeStatus="actual query source metadata unavailable";return;}
  this.nativeStatus="actual source birth batch encoded";
  const surf=be(0,this.surfaceArenaBuf),argsEntry=be(4,this.nativeArgs),rays=be(1,this.nativeRays),hits=be(2,this.nativeHits),map=be(3,this.nativeMap);
  this.dispatch(command,318,"WRF/finite Native source births",sh.nativeCollect,[[0,this.group(sh.nativeCollect,0,[surf,rays,hits,map,argsEntry,be(5,this.nativeOutput)])],[1,meta]],this.sourceArgsBuf,16);
  this.dispatch(command,318,"WRF/actual Native birth dispatch domain",sh.nativeFinish,[[0,this.group(sh.nativeFinish,0,[hits,argsEntry,be(6,this.nativeDispatch)])]],1);
  const pass=beginNativeComputePass(command,318,{label:"WRF/source actual geometry attributes"});
  query.encodeHitAttributes(command,this.nativeRays,this.nativeHits,cap,pass,0,0,this.nativeDispatch,0,false);
  pass.end();
  materials.encode(command,this.nativeHits,this.nativeOutput,false,feedback,cap,undefined,this.nativeDispatch,16,318,"WRF/source Native birth",undefined,0,0,this.nativeDispatch,32,false,undefined,0,cap);
  this.dispatch(command,318,"WRF/publish actual Native source material",sh.nativePublish,[[0,this.group(sh.nativePublish,0,[surf,hits,map,argsEntry,be(5,this.nativeOutput)])]],this.nativeDispatch,0);
 }
 async retire():Promise<void>{if(this.stopped)return;this.stopped=true;for(const b of [this.paramsBuf,this.dirtyBuf,this.occArenaBuf,this.surfaceArenaBuf,this.activeVoxelsBuf,this.activeArgsBuf,this.sourceArgsBuf,this.nativeRays,this.nativeHits,this.nativeOutput,this.nativeMap,this.nativeArgs,this.nativeDispatch,this.dummyCsmConstantsBuf])b.destroy();this.dummyEnvTex.destroy();this.dummyCsmAtlasTex.destroy();this.bindGroups.clear();if(this.accounting)for(const h of this.handles)this.accounting.destroyed(h);}
}

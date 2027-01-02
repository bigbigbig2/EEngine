import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GpuVramGovernor } from "../../gpu/GpuVramGovernor.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { PipelineCompilationQueue, PipelineCompilationPriority } from "../../gpu/PipelineCompilationQueue.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import type { PrimaryVisibilityPass } from "./PrimaryVisibilityPass.js";
import { GiExactTrace } from "../gi/GiExactTrace.js";
import { GpuGeometryDemandReadbackRingV1 } from "../../gpu/GeometryDemandReadbackRing.js";
import { GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GI_SECONDARY_MATERIAL_BYTES } from "../../shaders/gi/gi_secondary_material.js";
import { giSourceHeightHitBytes } from "../../shaders/gi/gi_source_height_context.js";
import { exactOpticalDemandWgsl, EXACT_OPTICAL_SETTINGS_BYTES, EXACT_OPTICAL_HEADER_BYTES, EXACT_OPTICAL_SPAN_DISPATCH_BYTES, EXACT_OPTICAL_DISPATCH_WGSL } from "../../shaders/transport/exact_optical_events.js";
import { opticalContinuationWgsl, OPTICAL_CONTINUATION_SETTINGS_BYTES, OPTICAL_CONTINUATION_STATE_BYTES } from "../../shaders/transport/optical_continuation.js";
import { OPTICAL_PRIMARY_BOUNDS_WGSL,OPTICAL_PRIMARY_BOUNDS_RASTER_WGSL,OPTICAL_PRIMARY_COMPOSITE_WGSL,OPTICAL_BOUNDS_HEADER_BYTES,OPTICAL_BOUNDS_RECORD_BYTES,OPTICAL_BOUNDS_PARAMS_BYTES,OPTICAL_BOUNDS_INITIAL_ARGS } from "../../shaders/transport/optical_primary_bounds.js";
import { THIN_ANGULAR_SEED_WGSL,THIN_ANGULAR_FINISH_WGSL } from "../../shaders/transport/thin_angular_residual.js";
import { opticalPrimaryVisibleRasterWgsl,opticalPrimaryRasterHitWgsl } from "../../shaders/transport/optical_primary_exact_raster.js";
import { OPTICAL_SCREEN_SEED_PARAMS_BYTES,OPTICAL_SCREEN_SEED_WGSL } from "../../shaders/transport/optical_screen_seed.js";
import { SHADOW_COMPARISON_SAMPLER_DESCRIPTOR } from "../../gpu/GPUSamplerCache.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import { INCIDENT_ENDPOINT_PARAMS_BYTES, INCIDENT_ENDPOINT_STATE_BYTES, incidentEndpointWgsl } from "../../shaders/transport/incident_endpoint.js";

import { WorldProbeTransport, type WorldProbeWork } from "./WorldProbeTransport.js";
import type { PrimaryIncidentGather } from "./PrimaryIncidentGather.js";
import { WORLD_PROBE_SPAN_WGSL,WORLD_PROBE_SCATTER_WGSL,WORLD_PROBE_LOCAL_TRACE_WGSL } from "../../shaders/transport/incident_directional_field.js";
import { worldProbeTerminalWgsl } from "../../shaders/transport/world_probe_terminal.js";
import { hddaSourceHitWgsl } from "../../shaders/transport/hdda_source_capture.js";
import type { HddaSourceWork } from "./HddaSourceField.js";
interface IncidentPipelines {
  endpoint:GPUComputePipeline;
  endpointSun?:GPUComputePipeline;
  directions?:Readonly<{dispatch:GPUComputePipeline;scatter:GPUComputePipeline;terminal:GPUComputePipeline;local:GPUComputePipeline;source:GPUComputePipeline}>;
  optical?:Readonly<{demand:GPUComputePipeline;dispatch:GPUComputePipeline;weight:GPUComputePipeline}>;
  endpointNoShadow?:GPUComputePipeline;
  glass?:Readonly<{bounds?:GPUComputePipeline;raster?:GPURenderPipeline;primary?:Readonly<{raster:GPURenderPipeline;hit:GPUComputePipeline;screenSeed:GPUComputePipeline}>;angular?:Readonly<{seed:GPUComputePipeline;finish:GPUComputePipeline}>;initial:GPUComputePipeline;next:GPUComputePipeline;composite:GPURenderPipeline}>;
}
const programs=new WeakMap<GPUDevice,Map<string,Promise<IncidentPipelines>>>();
function pipelines(device:GPUDevice,extended:boolean,dielectric:boolean,independent:boolean,celestial:boolean,mirror:boolean,glass:boolean,shadow:boolean,ordinary:boolean,csm:boolean,maskBanks:number,angularResidual:boolean,sourceBanks:number):Promise<IncidentPipelines>{
  let variants=programs.get(device);
  if(!variants){variants=new Map();programs.set(device,variants);}
  const key=`${Number(extended)}/${Number(dielectric)}/${Number(independent)}/${Number(celestial)}/${Number(mirror)}/${Number(glass)}/${Number(shadow)}/${Number(ordinary)}/${Number(csm)}/${maskBanks}/${Number(angularResidual)}/${sourceBanks}`;
  const cached=variants.get(key);if(cached)return cached;
  const compile=(label:string,code:string,entryPoint="main")=> PipelineCompilationQueue.forDevice(device).run(
    ()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code}),entryPoint}}),
    label,PipelineCompilationPriority.Material);
  const raster=(label:string,code:string,composite=false)=>PipelineCompilationQueue.forDevice(device).run(()=>{
    const module=device.createShaderModule({label,code});return device.createRenderPipelineAsync({label,layout:"auto",vertex:{module,entryPoint:composite?"vertex":"main"},primitive:{topology:"triangle-list"},...(composite?{fragment:{module,entryPoint:"fragment",targets:[{format:"rgba16float"},{format:"rgba8unorm"}]}}:{depthStencil:{format:"depth32float",depthWriteEnabled:true,depthCompare:"greater"}})});
  },label,PipelineCompilationPriority.Material);
  const primaryRaster=(banks:number)=>PipelineCompilationQueue.forDevice(device).run(()=>{
    const label="Optical/original primary visibility",module=device.createShaderModule({label,code:opticalPrimaryVisibleRasterWgsl(banks)});
    return device.createRenderPipelineAsync({label,layout:"auto",vertex:{module,entryPoint:"main"},fragment:{module,entryPoint:"fragment_main",targets:[{format:"r32uint"}]},primitive:{topology:"triangle-list",cullMode:"none"},depthStencil:{format:"depth32float",depthWriteEnabled:true,depthCompare:"greater"}});
  },"Optical/original primary visibility",PipelineCompilationPriority.Material);
  const result=Promise.all([
    compile("Incident/actual source material and sampled light",incidentEndpointWgsl(extended,celestial,false,dielectric)),
    (ordinary||mirror||glass)&&celestial&&csm?compile("Incident/actual shared Sun visibility",incidentEndpointWgsl(extended,true,true,dielectric)):Promise.resolve(undefined),
    ordinary?Promise.all([compile("World probes/actual compact span dispatch",WORLD_PROBE_SPAN_WGSL),compile("World probes/actual angular result scatter",WORLD_PROBE_SCATTER_WGSL),compile("Optical/shared world directional terminal",worldProbeTerminalWgsl(extended,dielectric,independent)),compile("World probes/canonical necessary local query",WORLD_PROBE_LOCAL_TRACE_WGSL),compile("HDDAGI/actual original face source",hddaSourceHitWgsl(sourceBanks))]).then(([dispatch,scatter,terminal,local,source])=>({dispatch,scatter,terminal,local,source})):Promise.resolve(undefined),
    mirror||glass?Promise.all([compile("Optical/current actual demand",exactOpticalDemandWgsl(glass,mirror,maskBanks>0)),compile("Optical/actual dispatch",EXACT_OPTICAL_DISPATCH_WGSL),compile("Optical/qualified actual incident weight",EXACT_MIRROR_WEIGHT_WGSL)]).then(([demand,dispatch,weight])=>({demand,dispatch,weight})):Promise.resolve(undefined),
    shadow?Promise.resolve(undefined):compile("Incident/actual endpoint without shadow demand",ENDPOINT_NO_SHADOW_WGSL),
    glass?Promise.all([maskBanks>0?Promise.resolve(undefined):compile("Optical/conservative actual source bounds",OPTICAL_PRIMARY_BOUNDS_WGSL,"classify"),maskBanks>0?Promise.resolve(undefined):raster("Optical/conservative tile demand",OPTICAL_PRIMARY_BOUNDS_RASTER_WGSL),maskBanks>0?Promise.all([primaryRaster(maskBanks),compile("Optical/canonical original primary hit",opticalPrimaryRasterHitWgsl(maskBanks)),compile("Optical/actual screen source upper bound",OPTICAL_SCREEN_SEED_WGSL)]).then(([raster,hit,screenSeed])=>({raster,hit,screenSeed})):Promise.resolve(undefined),angularResidual?Promise.all([compile("Optical/actual thin angular residual seed",THIN_ANGULAR_SEED_WGSL),compile("Optical/actual thin angular residual consume",THIN_ANGULAR_FINISH_WGSL)]).then(([seed,finish])=>({seed,finish})):Promise.resolve(undefined),compile("Optical/actual first interface",opticalContinuationWgsl(true,extended,true,dielectric,maskBanks>0)),compile("Optical/actual continuation",opticalContinuationWgsl(false,extended,true,dielectric)),raster("Optical/current physical glass composite",OPTICAL_PRIMARY_COMPOSITE_WGSL,true)]).then(([bounds,raster,primary,angular,initial,next,composite])=>({bounds,raster,primary,angular,initial,next,composite})):Promise.resolve(undefined)
  ]).then(([endpoint,endpointSun,directions,optical,endpointNoShadow,glass])=>({endpoint,endpointSun,directions,optical,endpointNoShadow,glass}));
  variants.set(key,result);void result.catch(()=>{if(variants!.get(key)===result)variants!.delete(key);});return result;
}
const OPTICAL_MAX_EVENTS=8;
const OPTICAL_PATH_FEEDBACK_BYTES=OPTICAL_MAX_EVENTS*16;
const ENDPOINT_NO_SHADOW_WGSL=/* wgsl */`
struct State{base:vec4f,direct:vec4f}
@group(0) @binding(0) var<storage,read> states:array<State>;
@group(0) @binding(1) var<storage,read_write> li:array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=arrayLength(&states)||i>=arrayLength(&li){return;}
 let s=states[i];li[i]=select(vec4f(0.0),vec4f(s.base.rgb,select(1.0,2.0,s.base.w==3.0)),(s.base.w==1.0||s.base.w==3.0)&&all(s.base.rgb>=vec3f(0.0))&&all(s.base.rgb<=vec3f(3.402823466e38)));
}`;
// Actual sparse high-frequency optical results, not a second ordinary GI field.
const EXACT_MIRROR_WEIGHT_WGSL=/* wgsl */`
@group(0) @binding(0) var<storage,read> weights:array<vec4f>;
@group(0) @binding(1) var<storage,read_write> received:array<vec4f>;
@group(0) @binding(2) var<storage,read> header:array<u32>;
@group(0) @binding(3) var<uniform> p:vec4u;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=min(header[0],arrayLength(&weights))||p.x+i>=arrayLength(&received){return;}
 let a=weights[i];let b=received[p.x+i];let value=a.rgb*b.rgb;
 received[p.x+i]=select(vec4f(0.0),vec4f(value,select(4.0,1.0,b.a==1.0)),a.a==2.0&&(b.a==1.0||b.a==2.0)&&all(value>=vec3f(0.0))&&all(value<=vec3f(3.402823466e38)));
}`;
const OPTICAL_RESULT_BYTES=16;
const INCIDENT_DISPATCH_BYTES=48;
class IncidentScratch extends GiGpuOwner {
  readonly radiance:GPUBuffer|null;
  readonly directions:Readonly<{capacity:number;args:GPUBuffer}>|null;
  readonly localRays:GPUBuffer;
  readonly opticalScreenCandidates:GPUBuffer|null;
  readonly localRadiance:GPUBuffer;
  readonly hits:GPUBuffer;
  readonly compatibility:GPUBuffer;
  readonly material:GPUBuffer;
  readonly visibilityRays:GPUBuffer;
  readonly state:GPUBuffer;
  readonly endpointParameters:GPUBuffer;
  readonly localTuples:GPUBuffer;
  readonly optical:Readonly<{rays:GPUBuffer;weights:GPUBuffer;header:GPUBuffer;args:GPUBuffer;params:GPUBuffer;weightParams:GPUBuffer}>|null;
  readonly glass:Readonly<{bounds:GPUBuffer|null;boundsParams:GPUBuffer;emptyVolume:GPUBuffer;params:GPUBuffer;dispatchParams:GPUBuffer;feedback:GPUBuffer;path:readonly {rays:GPUBuffer;states:GPUBuffer;header:GPUBuffer;args:GPUBuffer}[]}>|null;

  static bytes(span:number,lights:number,extended:boolean,sourceHeight:boolean,optical:number,glassCount:number,pathCapacity:number,directions:number,rasterPrimary:boolean):number{
    return (directions>0?Math.ceil(directions/span)*INCIDENT_DISPATCH_BYTES:0)+optical*(GI_SCENE_RAY_BYTES+32)+span*(GI_SCENE_RAY_BYTES*2+OPTICAL_RESULT_BYTES+GI_SCENE_MATERIAL_BYTES+GI_SECONDARY_MATERIAL_BYTES*(extended?2:1)+INCIDENT_ENDPOINT_STATE_BYTES)+
      giSourceHeightHitBytes(span,sourceHeight)+(rasterPrimary?span*16:0)+INCIDENT_ENDPOINT_PARAMS_BYTES+Math.max(16,lights*4)+EXACT_OPTICAL_SETTINGS_BYTES+EXACT_OPTICAL_HEADER_BYTES+16+Math.ceil(optical/span)*EXACT_OPTICAL_SPAN_DISPATCH_BYTES+
      (glassCount>0?(rasterPrimary?0:OPTICAL_BOUNDS_HEADER_BYTES+glassCount*OPTICAL_BOUNDS_RECORD_BYTES)+OPTICAL_BOUNDS_PARAMS_BYTES+16+OPTICAL_CONTINUATION_SETTINGS_BYTES+EXACT_OPTICAL_SETTINGS_BYTES+OPTICAL_PATH_FEEDBACK_BYTES+2*(pathCapacity*(GI_SCENE_RAY_BYTES+OPTICAL_CONTINUATION_STATE_BYTES)+16+Math.ceil(pathCapacity/span)*EXACT_OPTICAL_SPAN_DISPATCH_BYTES):0);
  }
  constructor(device:GPUDevice,readonly span:number,readonly lightCapacity:number,readonly extended:boolean,readonly sourceHeight:boolean,readonly opticalCapacity:number,readonly glassCount:number,readonly pathCapacity:number,readonly directionCapacity:number,readonly mirror:boolean,readonly shadow:boolean,readonly rasterPrimary:boolean,readonly trace:GiExactTrace,accounting:ResourceAccounting){
    super(device,"Transport/necessary high-frequency optical events",IncidentScratch.bytes(span,lightCapacity,extended,sourceHeight,opticalCapacity,glassCount,pathCapacity,directionCapacity,rasterPrimary),accounting);
    const s=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
    this.radiance=opticalCapacity>0?this.allocate("actual optical radiance",opticalCapacity*OPTICAL_RESULT_BYTES,s):null;
    this.directions=directionCapacity>0?Object.freeze({capacity:directionCapacity,args:this.allocate("actual angular span dispatch",Math.ceil(directionCapacity/span)*INCIDENT_DISPATCH_BYTES,s|GPUBufferUsage.INDIRECT)}):null;
    // Only actual closest surface queries require expanded hit attributes. Finite source visibility uses the common Core8 owner.
    this.hits=this.allocate("closest hit and later finite visibility",giSourceHeightHitBytes(span,sourceHeight),s);
    this.compatibility=this.allocate("native material routing",span*GI_SCENE_MATERIAL_BYTES,s);
    this.material=this.allocate("actual outgoing Native closures",span*GI_SECONDARY_MATERIAL_BYTES*(extended?2:1),s);
    this.visibilityRays=this.allocate("one finite sampled-light connection per endpoint",span*GI_SCENE_RAY_BYTES,s);
    this.state=this.allocate("outgoing contribution and visibility demand",span*INCIDENT_ENDPOINT_STATE_BYTES,s);
    this.localRays=this.allocate("actual compact trace span",span*GI_SCENE_RAY_BYTES,s);
    this.opticalScreenCandidates=rasterPrimary?this.allocate("actual primary thin screen source candidate",span*16,s):null;
    this.localRadiance=this.allocate("actual compact source span radiance",span*OPTICAL_RESULT_BYTES,s);
    this.endpointParameters=this.allocate("endpoint parameters",INCIDENT_ENDPOINT_PARAMS_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
    this.localTuples=this.allocate("complete active local light tuple domain",Math.max(16,lightCapacity*4),s);
    this.optical=opticalCapacity>0?Object.freeze({
      rays:this.allocate("actual sparse delta world requests",opticalCapacity*GI_SCENE_RAY_BYTES,s),
      weights:this.allocate("actual sparse delta spectral weights",opticalCapacity*16,s),
      header:this.allocate("actual sparse delta demand",EXACT_OPTICAL_HEADER_BYTES,s),
      args:this.allocate("actual sparse delta dispatch",Math.ceil(opticalCapacity/span)*EXACT_OPTICAL_SPAN_DISPATCH_BYTES,s|GPUBufferUsage.INDIRECT),
      params:this.allocate("sparse delta parameters",EXACT_OPTICAL_SETTINGS_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),
      weightParams:this.allocate("optical radiance base",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST)
    }):null;
    this.glass=glassCount>0?Object.freeze({
      bounds:rasterPrimary?null:this.allocate("actual optical candidate bounds and draw",OPTICAL_BOUNDS_HEADER_BYTES+glassCount*OPTICAL_BOUNDS_RECORD_BYTES,s|GPUBufferUsage.INDIRECT),
      boundsParams:this.allocate("actual optical bounds projection",OPTICAL_BOUNDS_PARAMS_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),
      emptyVolume:this.allocate("explicit unknown current volume",16,s),
      params:this.allocate("actual optical interface event params",OPTICAL_CONTINUATION_SETTINGS_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),
      dispatchParams:this.allocate("actual continuation range",EXACT_OPTICAL_SETTINGS_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),
      feedback:this.allocate("actual per-wave optical requests",OPTICAL_PATH_FEEDBACK_BYTES,s),
      path:Object.freeze(Array.from({length:2},(_,i)=>Object.freeze({
        rays:this.allocate(`actual optical continuation rays ${i}`,pathCapacity*GI_SCENE_RAY_BYTES,s),
        states:this.allocate(`actual optical continuation state ${i}`,pathCapacity*OPTICAL_CONTINUATION_STATE_BYTES,s),
        header:this.allocate(`actual optical continuation count ${i}`,16,s),
        args:this.allocate(`actual optical continuation dispatch ${i}`,Math.ceil(pathCapacity/span)*EXACT_OPTICAL_SPAN_DISPATCH_BYTES,s|GPUBufferUsage.INDIRECT)
      })))
    }):null;
    this.releases.push(()=>{void trace.retire();});
  }
}

export interface IncidentDirectionalProduct {
  readonly representativeMap:GPUTexture; // actual tile adaptive indices
  readonly visibility:GPUTexture;
  readonly field:GPUBuffer;
  readonly fieldBytes:number;
  readonly received?:GPUBuffer;
  readonly opticalMap?:GPUTexture;
}
export interface IncidentTransportInput {
  readonly command:GPUCommandContext;
  readonly snapshot:WorldSceneQuerySnapshot;
  readonly lights:GPULightCollection;
  readonly environment:PhysicalEnvironmentView|null;
  readonly physical:boolean;
  readonly solarEnabled:boolean;
  readonly sunDirection:readonly number[];
  readonly sunCosHalfAngle:number;
  readonly sunTanAngularRadius:number;
  readonly viewProjection:ArrayLike<number>;
  readonly inverseViewProjection:ArrayLike<number>;
  /** Actual current scene facts that change physical incident transport. */
  readonly physicalEpoch:Readonly<{casterRevision:number;materialIdentity:number;materialRevision:number;environmentRevision:number;sunRevision:number;movingBounds:Readonly<{min:readonly number[];max:readonly number[]}>|null;hasMovingInstances:boolean}>;
  /** Streaming address/residency token, never an authored physical identity. */
  readonly textureMappingGeneration:number;
  readonly frameIndex:number;
  readonly width:number;
  readonly height:number;
  readonly depth:GPUTextureView;
  readonly rt2?:GPUTextureView;
  readonly rt1?:GPUTextureView;
  readonly rt0?:GPUTextureView;
  readonly reflectionLobes?:GPUTextureView;
  readonly closurePool?:GPUBuffer;
  readonly sunMask?:GPUTextureView;
  readonly visibility:GPUTextureView;
  readonly representativeMap?:GPUTextureView;
  readonly primaryGather?:PrimaryIncidentGather;
  readonly cameraPosition:readonly number[];
  readonly cameraCut?:boolean;
  readonly hzb?:GPUTextureView;
  readonly sunShadow?:Readonly<{constants:GPUBuffer;atlas:GPUTextureView}>;
  readonly glassMask?:GPUTextureView;
  readonly glassWinner?:GPUTextureView;
  readonly residentClusters?:GPUBuffer;
  readonly glassBounds?:Readonly<{slots:GPUBuffer;instances:GPUBuffer;bounds:GPUBuffer;optics:GPUBuffer;count:number;projection:ArrayLike<number>;cameraPosition:readonly number[]}>;
  readonly opticalMap?:GPUTextureView;
}

export class IncidentTransportPass {
  private current:IncidentScratch|null=null;
  private readonly sunCompareSampler:GPUSampler;
  private pending:Promise<void>|null=null;
  private failure:unknown=null;
  private stopped=false;
  private readyPrograms:IncidentPipelines|null=null;
  private readyKey="";

  private readonly source:WorldProbeTransport;
  private currentField:GPUBuffer|null=null;
  private currentFieldBytes=0;
  private demandSequence=0;
  private opticalDemandCapacity=0;
  private opticalDemandRing:GpuGeometryDemandReadbackRingV1|null=null;
  private pathDemandRing:GpuGeometryDemandReadbackRingV1|null=null;
  private pathDemandCapacity=0;
  private observedOpticalWaves=OPTICAL_MAX_EVENTS;
  private lastPath:Readonly<{requested:number;overflow:number;unknown:number;remaining:number}>|null=null;
  private lastOptical:Readonly<{requested:number;overflow:number;unknown:number}>|null=null;
  constructor(private readonly device:GPUDevice,private readonly accounting:ResourceAccounting,private readonly governor:GpuVramGovernor,private readonly visibility:PrimaryVisibilityPass,private readonly wakeup?:()=>void){
    this.sunCompareSampler=device.createSampler(SHADOW_COMPARISON_SAMPLER_DESCRIPTOR);
    this.source=new WorldProbeTransport(device,accounting,governor,wakeup);
  }
  get usesRasterPrimary():boolean{return !!this.readyPrograms?.glass?.primary;}
  get opticalDemandEvidence(){return this.lastOptical;}
  get opticalPathEvidence(){return this.lastPath;}
  private observeOpticalDemand(command:GPUCommandContext,scratch:IncidentScratch):void{
    if(!scratch.optical)return;
    const ring=this.opticalDemandRing??=new GpuGeometryDemandReadbackRingV1({device:this.device,bytesPerSlot:EXACT_OPTICAL_HEADER_BYTES});
    const serial=++this.demandSequence,slot=ring.encode(command.gpu_encoder,scratch.optical.header,serial,EXACT_OPTICAL_HEADER_BYTES);if(slot===undefined)return;
    command.observeSubmission({submitted:fence=>{
      if(this.stopped){ring.cancel(slot);return;}ring.commit(slot);
      void fence.then(()=>this.stopped?[]:ring.poll(serial+1)).then(rows=>{
        if(this.stopped)return;
        for(const row of rows){try{if(this.current?.rasterPrimary!==scratch.rasterPrimary)continue;const h=new Uint32Array(row.bytes);this.lastOptical=Object.freeze({requested:h[0]!,overflow:h[1]!,unknown:h[2]!});
          if(h[0]!>this.opticalDemandCapacity){this.opticalDemandCapacity=h[0]!;if(h[0]!>scratch.opticalCapacity)this.wakeup?.();}
        }finally{ring.release(row.slotIndex);}}
      },error=>{if(!this.stopped){this.failure=error;this.wakeup?.();}});
    },aborted:()=>ring.cancel(slot),failed:()=>ring.cancel(slot)});
  }
  private observePathDemand(command:GPUCommandContext,scratch:IncidentScratch,activeWaves:number):void{
    if(!scratch.glass)return;
    const ring=this.pathDemandRing??=new GpuGeometryDemandReadbackRingV1({device:this.device,bytesPerSlot:OPTICAL_PATH_FEEDBACK_BYTES});
    const serial=++this.demandSequence,slot=ring.encode(command.gpu_encoder,scratch.glass.feedback,serial,OPTICAL_PATH_FEEDBACK_BYTES);if(slot===undefined)return;
    command.observeSubmission({submitted:fence=>{
      if(this.stopped){ring.cancel(slot);return;}ring.commit(slot);
      void fence.then(()=>this.stopped?[]:ring.poll(serial+1)).then(rows=>{
        if(this.stopped)return;
        for(const row of rows){
          try{
            const h=new Uint32Array(row.bytes);
            let requested=0,overflow=0,unknown=0,lastNonEmptyWave=0;
            for(let i=0;i<activeWaves;i++){
              const spawned=h[i*4]!;
              requested=Math.max(requested,spawned);
              overflow+=h[i*4+1]!;
              unknown+=h[i*4+2]!;
              if(spawned>0){lastNonEmptyWave=i+1;}
            }
            const remaining=h[(activeWaves-1)*4]!;
            this.lastPath=Object.freeze({requested,overflow,unknown,remaining});
            this.observedOpticalWaves=remaining>0
              ? OPTICAL_MAX_EVENTS
              : Math.min(OPTICAL_MAX_EVENTS,Math.max(2,lastNonEmptyWave+2));
            if(requested>this.pathDemandCapacity){
              this.pathDemandCapacity=requested;
              if(requested>scratch.pathCapacity){this.wakeup?.();}
            }
          }finally{ring.release(row.slotIndex);}
        }
      },error=>{if(!this.stopped){this.failure=error;this.wakeup?.();}});
    },aborted:()=>ring.cancel(slot),failed:()=>ring.cancel(slot)});
  }
  get pendingWork():Promise<void>|null{return this.pending??this.source.pendingWork;}

  prepare(snapshot:WorldSceneQuerySnapshot,width:number,height:number,localCount:number,celestial:boolean,mirror=false,glassCount=0,ordinary=true,shadow=true,csm=false,primaryPhaseCapacity=0):boolean{
    if(this.stopped)return false;
    if(this.failure)throw this.failure;
    const query=snapshot.query,materials=snapshot.fullMaterials?.materials,glass=glassCount>0;
    if(!query||!snapshot.standaloneReady||!snapshot.epochsConsistent||!materials?.secondaryExact)return false;
    // The scene world probe product owns a bounded actual angular update; views never duplicate it.
    const sourceReady=!ordinary||this.source.prepare(snapshot);
    if(!sourceReady)return false;
    const directionCapacity=ordinary?Math.max(this.source.rayCapacity,primaryPhaseCapacity):0;
    if(!mirror&&!glass&&!ordinary){
      if(this.current){void this.current.retire();this.current=null;this.readyPrograms=null;}
      return sourceReady;
    }
    if(shadow&&!this.visibility.prepareEndpoint(snapshot))return false;
    const zeroAlpha=query.hasQualifiedZeroAlphaGeometry(snapshot.command);
    const heightContext=materials.hasSourceHeight;
    if(heightContext&&!query.sourceHeightContextReady){void query.prepareSourceHeightContext();return false;}
    const extended=materials.secondaryExtended,dielectric=materials.secondaryContinuousDielectric,independent=materials.secondaryIndependent;
    // All currently published continuous thin surfaces have a complete real
    // original triangle domain, not an approximate cut or coverage shader.
    // Other optical domains keep the genuine necessary closest query.
    const actualBanks=glass&&snapshot.directionChangingTransparentCasters&&query.opticalRasterRows?(query.geometryAttributeResources?.bankCount??0):0;
    const maskBanks=actualBanks>0&&actualBanks+7<=this.device.limits.maxStorageBuffersPerShaderStage?actualBanks:0;
    const angularResidual=glass&&ordinary&&dielectric&&snapshot.directionChangingTransparentCasters;
    const sourceBanks=ordinary?(query.geometryAttributeResources?.bankCount??0):0;
    if(ordinary&&(sourceBanks===0||sourceBanks+9>this.device.limits.maxStorageBuffersPerShaderStage))return false;
    const maxOptical=Math.floor(Math.min(this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize)/GI_SCENE_RAY_BYTES);
    const rasterPrimary=maskBanks>0;
    if(rasterPrimary&&!query.opticalScreenSeedReady)void query.prepareOpticalScreenSeed();
    const sameOpticalDomain=this.current?.rasterPrimary===rasterPrimary;
    const opticalCapacity=mirror||glass?Math.min(width*height,maxOptical,Math.max(1,Math.ceil(width/16)*Math.ceil(height/16),sameOpticalDomain?this.opticalDemandCapacity:0)):0;
    const pathCapacity=glass?Math.min(Math.max(opticalCapacity,angularResidual?directionCapacity:0),
      Math.floor(this.device.limits.maxStorageBufferBindingSize/OPTICAL_CONTINUATION_STATE_BYTES),
      Math.max(1,Math.ceil(width/16)*Math.ceil(height/16),this.pathDemandCapacity,angularResidual?directionCapacity:0)):0;
    if(angularResidual&&pathCapacity<directionCapacity)return false;
    if((mirror||glass)&&opticalCapacity<1)throw new RangeError("Device cannot admit one true optical continuation");
    const availableSpan=Math.min(materials.secondaryDirectSpanCapacity,materials.coverageDirectSpanCapacity,
      Math.floor(this.device.limits.maxStorageBufferBindingSize/Math.max(GI_SECONDARY_MATERIAL_BYTES*(extended?2:1),giSourceHeightHitBytes(1,heightContext))));
    if(availableSpan<1)throw new RangeError("Device cannot admit one actual optical event");
    const key=`${Number(extended)}/${Number(dielectric)}/${Number(independent)}/${Number(celestial)}/${Number(mirror)}/${Number(glass)}/${Number(shadow)}/${Number(ordinary)}/${Number(csm)}/${maskBanks}/${Number(angularResidual)}/${sourceBanks}`;
    const scratch=this.current;
    const availableCurrent=!!(scratch?.valid&&(!scratch.trace.zeroAlphaOnly||zeroAlpha)&&scratch.span<=availableSpan&&scratch.directionCapacity>=directionCapacity&&scratch.lightCapacity>=localCount&&scratch.extended===extended&&scratch.sourceHeight===heightContext&&this.readyKey===key&&this.readyPrograms&&(mirror===scratch.mirror)&&(glass===(scratch.glassCount>0))&&shadow===scratch.shadow);
    if(availableCurrent&&scratch!.opticalCapacity>=opticalCapacity&&scratch!.glassCount>=glassCount&&scratch!.pathCapacity>=pathCapacity&&scratch!.directionCapacity>=directionCapacity)return sourceReady;
    if(this.pending)return sourceReady&&availableCurrent;
    const lights=Math.max(localCount,scratch?.lightCapacity??0,4);
    const optical=mirror||glass?Math.max(opticalCapacity,sameOpticalDomain?scratch?.opticalCapacity??0:0):0;
    const paths=glass?Math.max(pathCapacity,scratch?.pathCapacity??0):0;
    let span=Math.max(1,Math.min(Math.max(optical,paths,directionCapacity),availableSpan));
    const quote=(n:number)=>IncidentScratch.bytes(n,lights,extended,heightContext,optical,glassCount,paths,directionCapacity,rasterPrimary)+GiExactTrace.allocationBytes(n,zeroAlpha);
    while(span>1&&quote(span)>this.governor.transportAvailableBytes)span=Math.max(1,Math.floor(span/2));
    if(quote(span)>this.governor.transportAvailableBytes)return sourceReady&&availableCurrent;
    const job=this.governor.createTransportOwner(quote(span),async()=>{
      const built=await pipelines(this.device,extended,dielectric,independent,celestial,mirror,glass,shadow,ordinary,csm,maskBanks,angularResidual,sourceBanks);
      if(rasterPrimary)await query.prepareOpticalScreenSeed();
      const trace=await GiExactTrace.create(this.device,span,this.accounting,zeroAlpha);
      if(this.stopped){void trace.retire();return;}
      let next:IncidentScratch;
      try{next=new IncidentScratch(this.device,span,lights,extended,heightContext,optical,glassCount,paths,directionCapacity,mirror,shadow,rasterPrimary,trace,this.accounting);}catch(error){void trace.retire();throw error;}
      const old=this.current;if(old?.rasterPrimary!==rasterPrimary)this.opticalDemandCapacity=0;this.current=next;this.readyPrograms=built;this.readyKey=key;
      if(old)void old.retire();
    });
    this.pending=job;void job.then(()=>{this.pending=null;this.wakeup?.();},error=>{this.failure=error;this.pending=null;this.wakeup?.();});
    return sourceReady&&availableCurrent;
  }
  encode(input:IncidentTransportInput):void{
    const {command,snapshot,width,height}=input;
    this.currentField=null;this.currentFieldBytes=0;
    const scratch=this.current,psos=this.readyPrograms,query=snapshot.query,full=snapshot.fullMaterials;
    if(!scratch?.valid||!psos||!query||!full||snapshot.command!==command||!snapshot.standaloneReady||!snapshot.epochsConsistent||!full.materials.secondaryExact)
      throw new Error("Current true optical producer unavailable");
    const materials=full.materials;
    if(input.lights.activeLocalLightIds.length>scratch.lightCapacity||scratch.extended!==materials.secondaryExtended||scratch.sourceHeight!==materials.hasSourceHeight)
      throw new Error("Current optical material domain changed after preparation");
    const physical=input.physical,celestial=input.environment!==null;
    if(physical&&!input.environment?.ibl)throw new Error("Incident requires actual directional sky source");
    const sky=physical?input.environment!.ibl!:input.lights.authoredIbl;
    const envAtlas=sky.views.specular;
    const commandSeed=input.frameIndex>>>0;
    scratch.observe(command);
    const ep=new ArrayBuffer(INCIDENT_ENDPOINT_PARAMS_BYTES),ef=new Float32Array(ep),eu=new Uint32Array(ep);
    eu.set([scratch.span,input.lights.activeLocalLightIds.length,commandSeed,Number(input.solarEnabled&&celestial)],0);
    ef.set([input.sunDirection[0]!,input.sunDirection[1]!,input.sunDirection[2]!,input.sunCosHalfAngle],4);ef[13]=input.sunTanAngularRadius;
    const tuples=input.lights.activeLocalLightIds;
    if(tuples.length){const words=Uint32Array.from(tuples);command.writeBuffer(scratch.localTuples,0,words.buffer,0,words.byteLength);}
    const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
    const t=(binding:number,resource:GPUTextureView|GPUSampler):GPUBindGroupEntry=>({binding,resource});
    const dispatch=(label:string,scope:number,pipeline:GPUComputePipeline,entries:GPUBindGroupEntry[],x:number,y=1)=>{
      const pass=command.beginComputePass({label},scope);
      pass.setPipeline(pipeline);pass.setBindGroup(0,this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries}));pass.dispatchWorkgroups(x,y);pass.end();
    };
    const feedback=full.acquireVtQueryFeedback(command);
    const radiance=scratch.radiance;
    interface ResolveOptions {
      readonly label:string;
      readonly lowerLocalRays?:boolean;
      readonly allowSharedSunVisibility?:boolean;
      readonly opticalTerminalMode?:boolean;
      readonly primaryRaster?:boolean;
      readonly screenBound?:boolean;
      readonly sourceCapture?:Readonly<{work:GPUBuffer;source:HddaSourceWork}>;
      readonly usageEpoch?:number;
      readonly consume?:(first:number,n:number,argsOffset:number)=>void;
    }
    const resolve=(rays:GPUBuffer,rayCount:number,dispatchArgs:GPUBuffer,radianceBase:number,options:ResolveOptions)=>{
    const {
      label,
      lowerLocalRays=false,
      allowSharedSunVisibility=false,
      opticalTerminalMode=false,
      primaryRaster=false,
      screenBound=false,
      sourceCapture,
      usageEpoch=this.source.usageEpoch,
      consume
    }=options;
    for(let first=0;first<rayCount;first+=scratch.span){
    const n=Math.min(scratch.span,rayCount-first),argsOffset=(first/scratch.span)*INCIDENT_DISPATCH_BYTES;
    eu[0]=n;eu[2]=(commandSeed+first+radianceBase)>>>0;eu[12]=(argsOffset+16)/4+3;command.writeBuffer(scratch.endpointParameters,0,ep,0,ep.byteLength);
    if(scratch.localRays!==rays)command.copyBufferToBuffer(rays,first*GI_SCENE_RAY_BYTES,scratch.localRays,0,n*GI_SCENE_RAY_BYTES);
    if(lowerLocalRays&&psos.directions){
      const local=psos.directions.local,params=command.allocateTransientBufferAndLoad(Uint32Array.of((argsOffset+16)/4+3,0,0,0).buffer,GPUBufferUsage.UNIFORM);
      const pass=command.beginComputePass({label:"World probes/canonical uncovered physical ray"},408);
      pass.setPipeline(local);pass.setBindGroup(0,this.device.createBindGroup({layout:local.getBindGroupLayout(0),entries:[b(0,params),b(1,scratch.localRays),b(2,dispatchArgs)]}));
      pass.dispatchWorkgroupsIndirect(dispatchArgs,argsOffset+16);pass.end();
    }
    // Camera raster roots are already true nearest source surfaces within the
    // visible raster competition. Skip the expensive world closest solver
    // entirely when only those roots exist. In a mixed view the genuine
    // reflected-direction rays still query; camera raster markers have an
    // invalid interval so no tree or MASK traversal takes place for them.
    // After the actual first thin interface, try a currently visible original
    // source as an exact search bound, never as unqualified screen radiance.
    // The canonical query still re-intersects that original triangle and
    // competes against every real closer/tied/unknown/MASK source.
    let screenCandidates:GPUBuffer|undefined;
    if(screenBound&&scratch.opticalScreenCandidates&&psos.glass?.primary&&query.opticalScreenSeedReady&&input.residentClusters){
      const rows=query.rasterSpawnRows,geo=query.geometryAttributeResources;
      if(rows&&geo){
        const seed=psos.glass.primary.screenSeed;
        const raw=new ArrayBuffer(OPTICAL_SCREEN_SEED_PARAMS_BYTES);new Float32Array(raw).set(input.viewProjection,0);new Float32Array(raw).set(input.inverseViewProjection,16);
        new Uint32Array(raw).set([width,height,n,(argsOffset+16)/4+3],32);
        const params=command.allocateTransientBufferAndLoad(raw,GPUBufferUsage.UNIFORM);
        screenCandidates=scratch.opticalScreenCandidates;query.observe(command);
        const pass=command.beginComputePass({label:"Optical/current real screen source bound"},412);
        pass.setPipeline(seed);pass.setBindGroup(0,this.device.createBindGroup({layout:seed.getBindGroupLayout(0),entries:[
          b(0,params),b(1,scratch.localRays),t(2,input.depth),t(3,input.visibility),b(4,input.residentClusters),b(5,query.physicalOrdinalBuffer),b(6,geo.sourceSnapshot),b(7,rows),b(8,screenCandidates),b(9,dispatchArgs)
        ]}));pass.dispatchWorkgroupsIndirect(dispatchArgs,argsOffset+16);pass.end();
      }
    }
    if(sourceCapture){
      const source=psos.directions?.source,geo=query.geometryAttributeResources;
      if(!source||!geo)throw new Error("Actual HDDAGI source face geometry unavailable");
      const spanSettings=command.allocateTransientBufferAndLoad(Uint32Array.of(first,n,(argsOffset+16)/4+3,0).buffer,GPUBufferUsage.UNIFORM);
      query.observe(command);
      const pass=command.beginComputePass({label:"HDDAGI/capture original area-supported source face"},408);
      pass.setPipeline(source);pass.setBindGroup(0,this.device.createBindGroup({layout:source.getBindGroupLayout(0),entries:[
        ...geo.banks.map((bank,i)=>b(i,bank)),b(4,geo.directories),b(5,geo.transforms),b(6,geo.sourceSnapshot),
        b(7,sourceCapture.source.tasks),b(8,sourceCapture.source.coarseCells),b(9,sourceCapture.work),
        b(10,scratch.localRays),b(11,scratch.hits),b(12,spanSettings),b(13,dispatchArgs),b(14,sourceCapture.source.domain)
      ]}));pass.dispatchWorkgroupsIndirect(dispatchArgs,argsOffset+16);
      query.encodeHitAttributes(command,scratch.localRays,scratch.hits,n,pass,0,0,dispatchArgs,argsOffset+16,materials.hasSourceHeight);pass.end();
    }else if(!primaryRaster||scratch.mirror)scratch.trace.trace(command,query,materials,scratch.localRays,scratch.hits,n,undefined,label+" geometry",dispatchArgs,argsOffset,argsOffset+16,materials.hasSourceHeight,feedback,true,{buffer:dispatchArgs,offset:argsOffset+32},false,undefined,true,undefined,screenCandidates);
    if(primaryRaster){
      const primary=psos.glass?.primary,rows=query.opticalRasterRows,resources=query.geometryAttributeResources,g=scratch.glass;
      if(!primary||!rows||!resources||!g)throw new Error("Actual primary optical source domain changed after preparation");
      const settings=command.allocateTransientBufferAndLoad(Uint32Array.of(n,(argsOffset+16)/4+3,0,0).buffer,GPUBufferUsage.UNIFORM);
      query.observe(command);
      const pass=command.beginComputePass({label:"Optical/canonical original primary fact"},412);
      pass.setPipeline(primary.hit);pass.setBindGroup(0,this.device.createBindGroup({layout:primary.hit.getBindGroupLayout(0),entries:[
        ...resources.banks.map((bank,i)=>b(i,bank)),b(4,resources.directories),b(5,resources.transforms),b(6,resources.sourceSnapshot),b(7,rows.tasks),
        b(8,scratch.localRays),b(9,scratch.hits),b(10,settings),b(11,dispatchArgs),b(12,g.boundsParams)
      ]}));pass.dispatchWorkgroupsIndirect(dispatchArgs,argsOffset+16);
      // Reuse the same current Native data reconstruction owner. No second
      // material formula or triangle attribute interpretation is introduced.
      query.encodeHitAttributes(command,scratch.localRays,scratch.hits,n,pass,0,0,dispatchArgs,argsOffset+16,materials.hasSourceHeight);pass.end();
    }
    command.clearBuffer(scratch.compatibility,0,n*GI_SCENE_MATERIAL_BYTES);
      command.clearBuffer(scratch.material,0,n*materials.secondaryRecordBytes);
    materials.encode(command,scratch.hits,scratch.compatibility,false,feedback,n,undefined,dispatchArgs,argsOffset,409,label,undefined,0,0,dispatchArgs,argsOffset+32,materials.hasSourceHeight,scratch.material);
    // Alpha replay's bounded partition still scans its admitted span; stale
    // un-dispatched endpoint states must never create a real visibility ray.
    const endpointPass=command.beginComputePass({label:label+"/source BRDF, one sampled light"},410);
    const actualSun=allowSharedSunVisibility&&input.sunShadow&&psos.endpointSun;const endpoint=actualSun?actualSun:psos.endpoint;
    endpointPass.setPipeline(endpoint);endpointPass.setBindGroup(0,this.device.createBindGroup({layout:endpoint.getBindGroupLayout(0),entries:[b(0,scratch.endpointParameters),b(1,scratch.localRays),b(2,scratch.hits),b(3,scratch.material),b(4,input.lights.buffer_data),b(5,scratch.localTuples),b(6,scratch.visibilityRays),b(7,scratch.state),t(8,envAtlas),t(9,sky.sampler),...(celestial?[b(10,input.environment!.parameters)]:[]),b(11,dispatchArgs),...(actualSun?[b(12,input.sunShadow!.constants),t(13,input.sunShadow!.atlas),t(14,this.sunCompareSampler)]:[])]}));endpointPass.dispatchWorkgroupsIndirect(dispatchArgs,argsOffset+16);endpointPass.end();
    // Reuse the exact same finite-segment visibility/Alpha service as the
    // primary direct-light estimator. No second closest hit/attribute solve.
    if(scratch.shadow){if(!this.visibility.encodeEndpoint(command,snapshot,scratch.visibilityRays,scratch.state,scratch.localRadiance,n,{buffer:dispatchArgs,offset:argsOffset+16}))throw new Error("Incident selected source visibility is not physically available");}
    else{
      const p=psos.endpointNoShadow!;const pass=command.beginComputePass({label:label+"/actual no-shadow endpoint"},410);pass.setPipeline(p);pass.setBindGroup(0,this.device.createBindGroup({layout:p.getBindGroupLayout(0),entries:[b(0,scratch.state),b(1,scratch.localRadiance)]}));pass.dispatchWorkgroupsIndirect(dispatchArgs,argsOffset+16);pass.end();
    }
    // Exact hit material stays exact. Only the same actual low-frequency
    // incident product already made by the world owner is reused.
    if(input.representativeMap&&psos.directions){
      const terminal=psos.directions.terminal,params=command.allocateTransientBufferAndLoad(Uint32Array.of(usageEpoch,n,Number(opticalTerminalMode),0).buffer,GPUBufferUsage.UNIFORM);
      const pass=command.beginComputePass({label:label+"/shared physical terminal incident"},410);pass.setPipeline(terminal);pass.setBindGroup(0,this.device.createBindGroup({layout:terminal.getBindGroupLayout(0),entries:[b(0,params),b(1,scratch.localRays),b(2,scratch.hits),b(3,scratch.material),b(5,scratch.localRadiance),b(6,this.source.spatial),b(7,this.source.states),b(8,this.source.field),t(9,sky.views.dfg),t(10,sky.sampler),t(11,this.source.transferView)]}));pass.dispatchWorkgroupsIndirect(dispatchArgs,argsOffset+16);pass.end();
    }
    if(consume)consume(first,n,argsOffset);
    else if(radiance&&scratch.localRadiance!==radiance)command.copyBufferToBuffer(scratch.localRadiance,0,radiance,(radianceBase+first)*OPTICAL_RESULT_BYTES,n*OPTICAL_RESULT_BYTES);
    }};
    if(input.representativeMap){
      if(!input.rt0||!input.rt1||!input.rt2||!input.closurePool)throw new Error("Actual current Native source product is unavailable");
      const sourceInput={...input,rt0:input.rt0,rt1:input.rt1,rt2:input.rt2,closurePool:input.closurePool};
      const directions=scratch.directions,program=psos.directions;
      if(!directions||!program)throw new Error("Actual bounded angular work unavailable");
      const resolveExactDirection=(work:WorldProbeWork)=>{
        if(work.count>directions.capacity)throw new Error("Actual angular work exceeds admitted span capacity");
        const params=command.allocateTransientBufferAndLoad(Uint32Array.of(work.count,scratch.span,0,0).buffer,GPUBufferUsage.UNIFORM);
        const angular=work.sourceWork?undefined:psos.glass?.angular,continuation=angular?scratch.glass?.path[0]:undefined;
        if(angular&&(!continuation||work.count>scratch.pathCapacity))throw new Error("Actual thin optical residual storage unavailable");
        if(continuation)command.clearBuffer(continuation.header);
        dispatch("World probes/actual angular span dispatch",408,program.dispatch,[b(0,params),b(1,work.work),b(2,directions.args),b(3,work.rays)],Math.ceil(work.count/scratch.span));
        resolve(work.rays,work.count,directions.args,0,{
          label:work.sourceWork?"World probe actual surface source":work.viewResidual?"World probe uncovered local":"World probe necessary geometric residual",
          lowerLocalRays:!!work.viewResidual,
          allowSharedSunVisibility:true,
          opticalTerminalMode:!!psos.glass?.angular,
          usageEpoch:this.source.usageEpoch,
          sourceCapture:work.source?{work:work.work,source:work.source}:undefined,
          consume:(first,n,argsOffset)=>{
            const sp=command.allocateTransientBufferAndLoad(Uint32Array.of(first,n,8+3*work.count,(argsOffset+16)/4+3).buffer,GPUBufferUsage.UNIFORM);
            const pass=command.beginComputePass({label:"World probes/publish actual angular endpoint"},408);
            pass.setPipeline(program.scatter);pass.setBindGroup(0,this.device.createBindGroup({layout:program.scatter.getBindGroupLayout(0),entries:[b(0,sp),b(1,work.work),b(2,scratch.localRadiance),b(3,scratch.hits),b(4,directions.args)]}));
            pass.dispatchWorkgroupsIndirect(directions.args,argsOffset+16);pass.end();
            if(angular&&continuation){
              const seedParams=command.allocateTransientBufferAndLoad(Uint32Array.of(first,n,work.count,commandSeed).buffer,GPUBufferUsage.UNIFORM);
              const seed=command.beginComputePass({label:"Optical/actual thin source event"},412);seed.setPipeline(angular.seed);
              seed.setBindGroup(0,this.device.createBindGroup({layout:angular.seed.getBindGroupLayout(0),entries:[
                b(0,seedParams),b(1,scratch.localRays),b(2,scratch.hits),b(3,scratch.material),b(4,scratch.localRadiance),b(5,continuation.rays),b(6,continuation.states),b(7,continuation.header)
              ]}));seed.dispatchWorkgroupsIndirect(directions.args,argsOffset+16);seed.end();
            }
          }
        });
        if(angular&&continuation){
          const optical=psos.optical!;
          // Exact source roots only, at most one directed sample per true thin
          // intersection. No recursive world-source birth or dense path bank.
          const dp=new Uint32Array(EXACT_OPTICAL_SETTINGS_BYTES/4);dp[19]=work.count;dp[21]=scratch.span;
          const indirectParams=command.allocateTransientBufferAndLoad(dp.buffer,GPUBufferUsage.UNIFORM);
          dispatch("Optical/actual thin residual count",412,optical.dispatch,[b(0,indirectParams),b(1,continuation.header),b(2,continuation.args),b(3,continuation.rays)],Math.ceil(work.count/scratch.span));
          // Keep real requested/overflow/unknown in existing angular work
          // header for diagnostics. Ordinary scenes have no extra dispatch.
          command.copyBufferToBuffer(continuation.header,0,work.work,5*4,12);
          resolve(continuation.rays,work.count,continuation.args,0,{
            label:"World optical true endpoint",
            allowSharedSunVisibility:true,
            consume:(first,n,argsOffset)=>{
              const sp=command.allocateTransientBufferAndLoad(Uint32Array.of(first,n,8+3*work.count,(argsOffset+16)/4+3).buffer,GPUBufferUsage.UNIFORM);
              const pass=command.beginComputePass({label:"Optical/actual thin angular residual"},412);pass.setPipeline(angular.finish);
              pass.setBindGroup(0,this.device.createBindGroup({layout:angular.finish.getBindGroupLayout(0),entries:[b(0,sp),b(1,scratch.localRadiance),b(2,continuation.states),b(3,work.work),b(4,continuation.args)]}));
              pass.dispatchWorkgroupsIndirect(continuation.args,argsOffset+16);pass.end();
            }
          });
        }
      };
      const resolveDirection=(work:WorldProbeWork)=>{
        this.source.resolveAngular(sourceInput,work,resolveExactDirection);
        if(work.viewField)this.source.publishLocal(command,work);
      };
      const product=this.source.encode(sourceInput,resolveExactDirection);
      if(!product)throw new Error("Actual world directional probe product unavailable");
      if(!input.primaryGather)throw new Error("Current View primary incident owner unavailable");
      const gathered=input.primaryGather.encode({...sourceInput,representativeMap:input.representativeMap},this.source,resolveDirection);
      if(!gathered)throw new Error("Actual geometry-adaptive primary incident gather unavailable");
      this.currentField=gathered.field;this.currentFieldBytes=gathered.fieldBytes;
    }
    if(input.opticalMap){
      const o=scratch.optical,optical=psos.optical;
      if(!o||!optical||!radiance)throw new Error("Actual sparse delta transport missing current owner");
      const p=new ArrayBuffer(EXACT_OPTICAL_SETTINGS_BYTES),pf=new Float32Array(p),pu=new Uint32Array(p);
      pf.set(input.inverseViewProjection,0);pu.set([width,height,commandSeed,scratch.opticalCapacity],16);pf[20]=1e20;pu[21]=scratch.span;
      command.writeBuffer(o.params,0,p,0,p.byteLength);const w=new Uint32Array([0,0,0,0]);command.writeBuffer(o.weightParams,0,w.buffer,0,w.byteLength);
      const g=scratch.glass,glass=psos.glass;
      if(g&&glass){
        if(!input.glassMask)throw new Error("Optical primary depth publication absent");
        const bp=new ArrayBuffer(OPTICAL_BOUNDS_PARAMS_BYTES),bf=new Float32Array(bp),bu=new Uint32Array(bp);bf.set(input.viewProjection,0);bu.set([width,height,0,0],16);
        if(!glass.primary){
          const d=input.glassBounds;if(!d||!g.bounds||!glass.bounds)throw new Error("Actual unrepresented-source optical bounds absent");
          bu[18]=d.count;bu[19]=scratch.glassCount;
          const lo=[...d.cameraPosition],hi=[...d.cameraPosition],m=input.inverseViewProjection;
          for(const x of [-1,1])for(const y of [-1,1]){const v=[0,1,2,3].map(i=>m[i]!*x+m[4+i]!*y+m[8+i]!+m[12+i]!);if(!(Math.abs(v[3]!)>1e-20)||!v.every(Number.isFinite)){lo.fill(-3e38);hi.fill(3e38);continue;}for(let i=0;i<3;i++){const q=v[i]!/v[3]!;lo[i]=Math.min(lo[i]!,q);hi[i]=Math.max(hi[i]!,q);}}
          for(let i=0;i<3;i++){bf[20+i]=lo[i]!-Math.abs(lo[i]!)*1e-5-1e-4;bf[24+i]=hi[i]!+Math.abs(hi[i]!)*1e-5+1e-4;}
          command.writeBuffer(g.boundsParams,0,bp,0,bp.byteLength);const init=OPTICAL_BOUNDS_INITIAL_ARGS;command.writeBuffer(g.bounds,0,init.buffer as ArrayBuffer,0,init.byteLength);
          const groups=Math.ceil(d.count/64),gx=Math.min(Math.max(1,groups),this.device.limits.maxComputeWorkgroupsPerDimension);
          dispatch("Optical/actual conservative world bounds",412,glass.bounds,[b(0,g.boundsParams),b(1,d.slots),b(2,d.instances),b(3,d.bounds),b(4,d.optics),b(5,g.bounds)],gx,Math.max(1,Math.ceil(groups/gx)));
        }else command.writeBuffer(g.boundsParams,0,bp,0,bp.byteLength);
        if(glass.primary){
          const exact=query.opticalRasterRows,resources=query.geometryAttributeResources;
          if(!exact||!resources||!input.glassWinner)throw new Error("Complete original primary optical visibility publication absent");
          query.observe(command);
          const mask=command.beginRenderPass({label:"Optical/actual original triangle visibility",colorAttachments:[{view:input.glassWinner,loadOp:"clear",clearValue:{r:0,g:0,b:0,a:0},storeOp:"store"}],depthStencilAttachment:{view:input.glassMask,depthLoadOp:"clear",depthClearValue:0,depthStoreOp:"store"}},412);
          mask.setPipeline(glass.primary.raster);
          mask.setBindGroup(0,this.device.createBindGroup({layout:glass.primary.raster.getBindGroupLayout(0),entries:[
            ...resources.banks.map((bank,i)=>b(i,bank)),b(4,resources.directories),b(5,resources.transforms),b(6,resources.sourceSnapshot),b(7,exact.tasks),b(8,g.boundsParams)
          ]}));mask.draw(3,exact.triangleCount);mask.end();
        }else{
          if(input.glassWinner||!glass.raster||!g.bounds)throw new Error("Conservative optical demand domain mismatch");
          const mask=command.beginRenderPass({label:"Optical/conservative nonrepresented near tile",colorAttachments:[],depthStencilAttachment:{view:input.glassMask,depthLoadOp:"clear",depthClearValue:0,depthStoreOp:"store"}},412);
          mask.setPipeline(glass.raster);mask.setBindGroup(0,this.device.createBindGroup({layout:glass.raster.getBindGroupLayout(0),entries:[b(0,g.bounds)]}));mask.drawIndirect(g.bounds,0);mask.end();
        }
      }
      command.clearBuffer(o.header);
      dispatch("Optical/actual current demand",412,optical.demand,[b(0,o.params),t(2,input.depth),...(scratch.mirror?[t(1,input.rt2!),t(3,input.visibility),t(4,input.rt1!),t(5,input.reflectionLobes!)]:[]),t(6,input.opticalMap),b(7,o.rays),b(8,o.weights),b(9,o.header),...(input.glassMask?[t(10,input.glassMask)]:[]),...(input.glassWinner?[t(11,input.glassWinner)]:[])],Math.ceil(width/8),Math.ceil(height/8));
      this.observeOpticalDemand(command,scratch);
      dispatch("Optical/actual sparse dispatch",412,optical.dispatch,[b(0,o.params),b(1,o.header),b(2,o.args),b(3,o.rays)],Math.ceil(scratch.opticalCapacity/scratch.span));
      if(g&&glass){
        command.clearBuffer(radiance,0,scratch.opticalCapacity*16);command.clearBuffer(g.feedback);command.clearBuffer(g.emptyVolume);
        const pathParams=p.slice(0),pp=new Uint32Array(pathParams);pp[19]=scratch.pathCapacity;command.writeBuffer(g.dispatchParams,0,pathParams,0,pathParams.byteLength);
        const volume=snapshot.opticalVolumes;let next=g.path[0]!;
        if(input.cameraCut||input.physicalEpoch.hasMovingInstances){this.observedOpticalWaves=OPTICAL_MAX_EVENTS;}
        const activeWaves=Math.min(OPTICAL_MAX_EVENTS,Math.max(2,this.observedOpticalWaves));
        for(let step=0;step<activeWaves;step++){
          const initial=step===0,current=initial?null:g.path[(step-1)&1]!;next=g.path[step&1]!;
          const sourceRays=initial?o.rays:current!.rays,sourceHeader=initial?o.header:current!.header,sourceArgs=initial?o.args:current!.args,sourceCapacity=initial?scratch.opticalCapacity:scratch.pathCapacity;
          command.clearBuffer(next.header);
          const pipeline=initial?glass.initial:glass.next;
          resolve(sourceRays,sourceCapacity,sourceArgs,0,{
            label:"Optical interface",
            allowSharedSunVisibility:true,
            opticalTerminalMode:true,
            usageEpoch:this.source.usageEpoch,
            primaryRaster:initial&&!!glass.primary,
            screenBound:step===1&&!!glass.primary,
            consume:(first,n,argsOffset)=>{
              const cp=new ArrayBuffer(OPTICAL_CONTINUATION_SETTINGS_BYTES),cf=new Float32Array(cp),cu=new Uint32Array(cp);cf.set(input.inverseViewProjection,0);
              cu.set([first,n,sourceCapacity,scratch.opticalCapacity],16);cu.set([0,commandSeed,step,volume?.serial??0],20);cu.set([width,height,scratch.pathCapacity,activeWaves],24);cf[28]=1e20;cf[29]=Number(snapshot.directionChangingTransparentCasters);
              command.writeBuffer(g.params,0,cp,0,cp.byteLength);
              const event=command.beginComputePass({label:"Optical/actual physical continuation"},412);event.setPipeline(pipeline);event.setBindGroup(0,this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[b(0,g.params),b(1,sourceHeader),b(2,scratch.localRays),b(3,scratch.hits),b(4,scratch.material),b(5,scratch.localRadiance),b(6,initial?o.weights:current!.states),b(7,volume?.buffer??g.emptyVolume),b(8,next.rays),b(9,next.states),b(10,next.header),b(11,radiance),...(initial&&g.bounds?[b(12,g.bounds)]:[])]}));event.dispatchWorkgroupsIndirect(sourceArgs,argsOffset+16);event.end();
            }
          });
          command.copyBufferToBuffer(next.header,0,g.feedback,step*16,16);
          if(step+1<activeWaves)dispatch("Optical/actual continuation dispatch",412,optical.dispatch,[b(0,g.dispatchParams),b(1,next.header),b(2,next.args),b(3,next.rays)],Math.ceil(scratch.pathCapacity/scratch.span));
        }
        this.observePathDemand(command,scratch,activeWaves);
      }else{
        resolve(o.rays,scratch.opticalCapacity,o.args,0,{label:"Optical delta",allowSharedSunVisibility:true});
        dispatch("Optical/actual endpoint spectral weight",412,optical.weight,[b(0,o.weights),b(1,radiance),b(2,o.header),b(3,o.weightParams)],Math.ceil(scratch.opticalCapacity/64));
      }
    }
  }
  product(representativeMap:GPUTexture,visibility:GPUTexture,opticalMap?:GPUTexture):IncidentDirectionalProduct{
    if(!this.currentField)throw new Error("Current world incident product unavailable");
    const received=opticalMap?this.current?.radiance??undefined:undefined;
    if(opticalMap&&!received)throw new Error("Current necessary optical product unavailable");
    return {representativeMap,visibility,field:this.currentField,fieldBytes:this.currentFieldBytes,...(opticalMap?{opticalMap,received}: {})};
  }
  compositeGlass(command:GPUCommandContext,map:GPUTexture,hdr:GPUTexture,response:GPUTexture,preExposure:GPUBuffer):void{
    const s=this.current,glass=this.readyPrograms?.glass;if(!s?.optical||!s.radiance||!glass)throw new Error("No true current optical composite");
    s.observe(command);const pass=command.beginRenderPass({label:"Optical/actual glass replacement",colorAttachments:[{view:createNativeTextureView(hdr),loadOp:"load",storeOp:"store"},{view:createNativeTextureView(response),loadOp:"load",storeOp:"store"}]},413);
    pass.setPipeline(glass.composite);pass.setBindGroup(0,this.device.createBindGroup({layout:glass.composite.getBindGroupLayout(0),entries:[{binding:0,resource:createNativeTextureView(map)},{binding:1,resource:{buffer:s.radiance}},{binding:2,resource:{buffer:s.optical.weightParams}},{binding:3,resource:{buffer:preExposure}}]}));pass.draw(3);pass.end();
  }
  retire():void{
    this.stopped=true;this.source.destroy();this.currentField=null;this.currentFieldBytes=0;
    const current=this.current,opticalRing=this.opticalDemandRing,pathRing=this.pathDemandRing;
    this.current=null;this.opticalDemandRing=null;this.pathDemandRing=null;
    if(current)void current.retire().then(()=>{opticalRing?.destroy();pathRing?.destroy();});else{opticalRing?.destroy();pathRing?.destroy();}
    this.readyPrograms=null;
  }
}

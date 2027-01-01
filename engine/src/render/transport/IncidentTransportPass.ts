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
import { SHADOW_COMPARISON_SAMPLER_DESCRIPTOR } from "../../gpu/GPUSamplerCache.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import { INCIDENT_ENDPOINT_PARAMS_BYTES, INCIDENT_ENDPOINT_STATE_BYTES, incidentEndpointWgsl } from "../../shaders/transport/incident_endpoint.js";

import { WorldSourceLighting, type WorldSourceUnknownWork } from "./WorldSourceLighting.js";
import type { PrimaryIncidentGather } from "./PrimaryIncidentGather.js";
import type { FiniteSpecularView } from "./FiniteSpecularView.js";
import { WORLD_SOURCE_RESIDUAL_COMPACT_WGSL,WORLD_SOURCE_RESIDUAL_DISPATCH_WGSL,WORLD_SOURCE_RESIDUAL_SCATTER_WGSL,WORLD_SOURCE_EXACT_TERMINAL_WGSL,WORLD_SOURCE_SHADOW_RESIDUAL_COMPACT_WGSL,WORLD_SOURCE_SHADOW_RESIDUAL_GATHER_WGSL,WORLD_SOURCE_SHADOW_RESIDUAL_SCATTER_WGSL } from "../../shaders/transport/world_source_residual.js";
interface IncidentPipelines {
  endpoint:GPUComputePipeline;
  endpointSun?:GPUComputePipeline;
  residual?:Readonly<{compact:GPUComputePipeline;dispatch:GPUComputePipeline;scatter:GPUComputePipeline;terminal:GPUComputePipeline;shadowCompact:GPUComputePipeline;shadowGather:GPUComputePipeline;shadowScatter:GPUComputePipeline}>;
  optical?:Readonly<{demand:GPUComputePipeline;dispatch:GPUComputePipeline;weight:GPUComputePipeline}>;
  endpointNoShadow?:GPUComputePipeline;
  glass?:Readonly<{bounds:GPUComputePipeline;raster:GPURenderPipeline;initial:GPUComputePipeline;next:GPUComputePipeline;composite:GPURenderPipeline}>;
}
const programs=new WeakMap<GPUDevice,Map<string,Promise<IncidentPipelines>>>();
function pipelines(device:GPUDevice,extended:boolean,physical:boolean,mirror:boolean,glass:boolean,shadow:boolean,ordinary:boolean,csm:boolean):Promise<IncidentPipelines>{
  let variants=programs.get(device);
  if(!variants){variants=new Map();programs.set(device,variants);}
  const key=`${Number(extended)}/${Number(physical)}/${Number(mirror)}/${Number(glass)}/${Number(shadow)}/${Number(ordinary)}/${Number(csm)}`;
  const cached=variants.get(key);if(cached)return cached;
  const compile=(label:string,code:string,entryPoint="main")=> PipelineCompilationQueue.forDevice(device).run(
    ()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code}),entryPoint}}),
    label,PipelineCompilationPriority.Material);
  const raster=(label:string,code:string,composite=false)=>PipelineCompilationQueue.forDevice(device).run(()=>{
    const module=device.createShaderModule({label,code});return device.createRenderPipelineAsync({label,layout:"auto",vertex:{module,entryPoint:composite?"vertex":"main"},primitive:{topology:"triangle-list"},...(composite?{fragment:{module,entryPoint:"fragment",targets:[{format:"rgba16float"},{format:"rgba8unorm"}]}}:{depthStencil:{format:"depth32float",depthWriteEnabled:true,depthCompare:"greater"}})});
  },label,PipelineCompilationPriority.Material);
  const result=Promise.all([
    compile("Incident/actual source material and sampled light",incidentEndpointWgsl(extended,physical)),
    ordinary&&physical&&csm?compile("Incident/ordinary actual shared Sun visibility",incidentEndpointWgsl(extended,true,true)):Promise.resolve(undefined),
    ordinary?Promise.all([compile("World source/necessary precise residual",WORLD_SOURCE_RESIDUAL_COMPACT_WGSL),compile("World source/actual residual dispatch",WORLD_SOURCE_RESIDUAL_DISPATCH_WGSL),compile("World source/publish true unresolved residual",WORLD_SOURCE_RESIDUAL_SCATTER_WGSL),compile("Optical/shared terminal incident field",WORLD_SOURCE_EXACT_TERMINAL_WGSL),compile("World source/necessary precise shadow residual",WORLD_SOURCE_SHADOW_RESIDUAL_COMPACT_WGSL),compile("World source/finite visibility state",WORLD_SOURCE_SHADOW_RESIDUAL_GATHER_WGSL),compile("World source/publish actual finite visibility",WORLD_SOURCE_SHADOW_RESIDUAL_SCATTER_WGSL)]).then(([compact,dispatch,scatter,terminal,shadowCompact,shadowGather,shadowScatter])=>({compact,dispatch,scatter,terminal,shadowCompact,shadowGather,shadowScatter})):Promise.resolve(undefined),
    mirror||glass?Promise.all([compile("Optical/current actual demand",exactOpticalDemandWgsl(glass,mirror)),compile("Optical/actual dispatch",EXACT_OPTICAL_DISPATCH_WGSL),compile("Optical/qualified actual incident weight",EXACT_MIRROR_WEIGHT_WGSL)]).then(([demand,dispatch,weight])=>({demand,dispatch,weight})):Promise.resolve(undefined),
    shadow?Promise.resolve(undefined):compile("Incident/actual endpoint without shadow demand",ENDPOINT_NO_SHADOW_WGSL),
    glass?Promise.all([compile("Optical/conservative actual source bounds",OPTICAL_PRIMARY_BOUNDS_WGSL,"classify"),raster("Optical/conservative tile demand",OPTICAL_PRIMARY_BOUNDS_RASTER_WGSL),compile("Optical/actual first interface",opticalContinuationWgsl(true,extended,true)),compile("Optical/actual continuation",opticalContinuationWgsl(false,extended,true)),raster("Optical/current physical glass composite",OPTICAL_PRIMARY_COMPOSITE_WGSL,true)]).then(([bounds,raster,initial,next,composite])=>({bounds,raster,initial,next,composite})):Promise.resolve(undefined)
  ]).then(([endpoint,endpointSun,residual,optical,endpointNoShadow,glass])=>({endpoint,endpointSun,residual,optical,endpointNoShadow,glass}));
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
 let s=states[i];li[i]=select(vec4f(0.0),vec4f(s.base.rgb,1.0),s.base.w==1.0&&all(s.base.rgb>=vec3f(0.0))&&all(s.base.rgb<=vec3f(3.402823466e38)));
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
 received[p.x+i]=select(vec4f(0.0),vec4f(value,1.0),a.a==2.0&&b.a==1.0&&all(value>=vec3f(0.0))&&all(value<=vec3f(3.402823466e38)));
}`;
const OPTICAL_RESULT_BYTES=16;
const INCIDENT_DISPATCH_BYTES=48;
class IncidentScratch extends GiGpuOwner {
  readonly radiance:GPUBuffer|null;
  readonly residual:Readonly<{capacity:number;rays:GPUBuffer;indices:GPUBuffer;args:GPUBuffer;header:GPUBuffer}>|null;
  readonly localRays:GPUBuffer;
  readonly localRadiance:GPUBuffer;
  readonly hits:GPUBuffer;
  readonly compatibility:GPUBuffer;
  readonly material:GPUBuffer;
  readonly visibilityRays:GPUBuffer;
  readonly state:GPUBuffer;
  readonly endpointParameters:GPUBuffer;
  readonly localTuples:GPUBuffer;
  readonly optical:Readonly<{rays:GPUBuffer;weights:GPUBuffer;header:GPUBuffer;args:GPUBuffer;params:GPUBuffer;weightParams:GPUBuffer}>|null;
  readonly glass:Readonly<{bounds:GPUBuffer;boundsParams:GPUBuffer;emptyVolume:GPUBuffer;params:GPUBuffer;dispatchParams:GPUBuffer;feedback:GPUBuffer;path:readonly {rays:GPUBuffer;states:GPUBuffer;header:GPUBuffer;args:GPUBuffer}[]}>|null;

  static bytes(span:number,lights:number,extended:boolean,sourceHeight:boolean,optical:number,glassCount:number,pathCapacity:number,residual:number):number{
    return (residual>0?residual*(GI_SCENE_RAY_BYTES+4)+16+Math.ceil(residual/span)*INCIDENT_DISPATCH_BYTES:0)+optical*(GI_SCENE_RAY_BYTES+32)+span*(GI_SCENE_RAY_BYTES*2+OPTICAL_RESULT_BYTES+GI_SCENE_MATERIAL_BYTES+GI_SECONDARY_MATERIAL_BYTES*(extended?2:1)+INCIDENT_ENDPOINT_STATE_BYTES)+
      giSourceHeightHitBytes(span,sourceHeight)+INCIDENT_ENDPOINT_PARAMS_BYTES+Math.max(16,lights*4)+EXACT_OPTICAL_SETTINGS_BYTES+EXACT_OPTICAL_HEADER_BYTES+16+Math.ceil(optical/span)*EXACT_OPTICAL_SPAN_DISPATCH_BYTES+
      (glassCount>0?OPTICAL_BOUNDS_HEADER_BYTES+glassCount*OPTICAL_BOUNDS_RECORD_BYTES+OPTICAL_BOUNDS_PARAMS_BYTES+16+OPTICAL_CONTINUATION_SETTINGS_BYTES+EXACT_OPTICAL_SETTINGS_BYTES+OPTICAL_PATH_FEEDBACK_BYTES+2*(pathCapacity*(GI_SCENE_RAY_BYTES+OPTICAL_CONTINUATION_STATE_BYTES)+16+Math.ceil(pathCapacity/span)*EXACT_OPTICAL_SPAN_DISPATCH_BYTES):0);
  }
  constructor(device:GPUDevice,readonly span:number,readonly lightCapacity:number,readonly extended:boolean,readonly sourceHeight:boolean,readonly opticalCapacity:number,readonly glassCount:number,readonly pathCapacity:number,readonly residualCapacity:number,readonly mirror:boolean,readonly shadow:boolean,readonly trace:GiExactTrace,accounting:ResourceAccounting){
    super(device,"Transport/necessary high-frequency optical events",IncidentScratch.bytes(span,lightCapacity,extended,sourceHeight,opticalCapacity,glassCount,pathCapacity,residualCapacity),accounting);
    const s=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
    this.radiance=opticalCapacity>0?this.allocate("actual optical radiance",opticalCapacity*OPTICAL_RESULT_BYTES,s):null;
    this.residual=residualCapacity>0?Object.freeze({capacity:residualCapacity,rays:this.allocate("actual unresolved world-source rays",residualCapacity*GI_SCENE_RAY_BYTES,s),indices:this.allocate("actual unresolved source lane indices",residualCapacity*4,s),header:this.allocate("actual unresolved source count",16,s),args:this.allocate("actual source residual dispatch",Math.ceil(residualCapacity/span)*INCIDENT_DISPATCH_BYTES,s|GPUBufferUsage.INDIRECT)}):null;
    // Only actual closest surface queries require expanded hit attributes. Finite source visibility uses the common Core8 owner.
    this.hits=this.allocate("closest hit and later finite visibility",giSourceHeightHitBytes(span,sourceHeight),s);
    this.compatibility=this.allocate("native material routing",span*GI_SCENE_MATERIAL_BYTES,s);
    this.material=this.allocate("actual outgoing Native closures",span*GI_SECONDARY_MATERIAL_BYTES*(extended?2:1),s);
    this.visibilityRays=this.allocate("one finite sampled-light connection per endpoint",span*GI_SCENE_RAY_BYTES,s);
    this.state=this.allocate("outgoing contribution and visibility demand",span*INCIDENT_ENDPOINT_STATE_BYTES,s);
    this.localRays=this.allocate("actual compact trace span",span*GI_SCENE_RAY_BYTES,s);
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
      bounds:this.allocate("actual optical candidate bounds and draw",OPTICAL_BOUNDS_HEADER_BYTES+glassCount*OPTICAL_BOUNDS_RECORD_BYTES,s|GPUBufferUsage.INDIRECT),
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
  readonly finiteRadiance?:GPUTexture;
  readonly field:GPUBuffer;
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
  readonly physicalEpoch:Readonly<{casterRevision:number;materialIdentity:number;materialRevision:number;textureRevision:number;environmentRevision:number;sunRevision:number;movingBounds:Readonly<{min:readonly number[];max:readonly number[]}>|null;hasMovingInstances:boolean}>;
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
  readonly finiteView?:FiniteSpecularView;
  readonly cameraPosition:readonly number[];
  readonly cameraCut?:boolean;
  readonly hzb?:GPUTextureView;
  readonly sunShadow?:Readonly<{constants:GPUBuffer;atlas:GPUTextureView}>;
  readonly glassMask?:GPUTextureView;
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

  private readonly source:WorldSourceLighting;
  private currentField:GPUBuffer|null=null;
  private currentFinite:GPUTexture|undefined;
  private demandSequence=0;
  private opticalDemandCapacity=0;
  private opticalDemandRing:GpuGeometryDemandReadbackRingV1|null=null;
  private pathDemandRing:GpuGeometryDemandReadbackRingV1|null=null;
  private pathDemandCapacity=0;
  private lastPath:Readonly<{requested:number;overflow:number;unknown:number;remaining:number}>|null=null;
  private lastOptical:Readonly<{requested:number;overflow:number;unknown:number}>|null=null;
  constructor(private readonly device:GPUDevice,private readonly accounting:ResourceAccounting,private readonly governor:GpuVramGovernor,private readonly visibility:PrimaryVisibilityPass,private readonly wakeup?:()=>void){
    this.sunCompareSampler=device.createSampler(SHADOW_COMPARISON_SAMPLER_DESCRIPTOR);
    this.source=new WorldSourceLighting(device,accounting,governor,wakeup);
  }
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
        for(const row of rows){try{const h=new Uint32Array(row.bytes);this.lastOptical=Object.freeze({requested:h[0]!,overflow:h[1]!,unknown:h[2]!});
          if(h[0]!>this.opticalDemandCapacity){this.opticalDemandCapacity=h[0]!;if(h[0]!>scratch.opticalCapacity)this.wakeup?.();}
        }finally{ring.release(row.slotIndex);}}
      },error=>{if(!this.stopped){this.failure=error;this.wakeup?.();}});
    },aborted:()=>ring.cancel(slot),failed:()=>ring.cancel(slot)});
  }
  private observePathDemand(command:GPUCommandContext,scratch:IncidentScratch):void{
    if(!scratch.glass)return;
    const ring=this.pathDemandRing??=new GpuGeometryDemandReadbackRingV1({device:this.device,bytesPerSlot:OPTICAL_PATH_FEEDBACK_BYTES});
    const serial=++this.demandSequence,slot=ring.encode(command.gpu_encoder,scratch.glass.feedback,serial,OPTICAL_PATH_FEEDBACK_BYTES);if(slot===undefined)return;
    command.observeSubmission({submitted:fence=>{
      if(this.stopped){ring.cancel(slot);return;}ring.commit(slot);
      void fence.then(()=>this.stopped?[]:ring.poll(serial+1)).then(rows=>{
        if(this.stopped)return;for(const row of rows){try{const h=new Uint32Array(row.bytes);let requested=0,overflow=0,unknown=0;for(let i=0;i<OPTICAL_MAX_EVENTS;i++){requested=Math.max(requested,h[i*4]!);overflow+=h[i*4+1]!;unknown+=h[i*4+2]!;}
          this.lastPath=Object.freeze({requested,overflow,unknown,remaining:h[(OPTICAL_MAX_EVENTS-1)*4]!});if(requested>this.pathDemandCapacity){this.pathDemandCapacity=requested;if(requested>scratch.pathCapacity)this.wakeup?.();}
        }finally{ring.release(row.slotIndex);}}
      },error=>{if(!this.stopped){this.failure=error;this.wakeup?.();}});
    },aborted:()=>ring.cancel(slot),failed:()=>ring.cancel(slot)});
  }
  get pendingWork():Promise<void>|null{return this.pending??this.source.pendingWork;}

  prepare(snapshot:WorldSceneQuerySnapshot,width:number,height:number,localCount:number,physical:boolean,mirror=false,glassCount=0,ordinary=true,shadow=true,csm=false,primaryPhaseCapacity=0):boolean{
    if(this.stopped)return false;
    if(this.failure)throw this.failure;
    const query=snapshot.query,materials=snapshot.fullMaterials?.materials,glass=glassCount>0;
    if(!query||!snapshot.standaloneReady||!snapshot.epochsConsistent||!materials?.secondaryExact)return false;
    // The source field never requests precise endpoint visibility/geometry
    // just to produce the ordinary low-frequency transport product.
    const sourceReady=!ordinary||this.source.prepare(snapshot,physical,csm,localCount);
    if(!sourceReady)return false;
    const residualCapacity=ordinary?Math.max(Math.ceil(this.source.capacity/16),primaryPhaseCapacity):0;
    if(!mirror&&!glass&&!ordinary){
      if(this.current){void this.current.retire();this.current=null;this.readyPrograms=null;}
      return sourceReady;
    }
    if(shadow&&!this.visibility.prepareEndpoint(snapshot))return false;
    const zeroAlpha=query.hasQualifiedZeroAlphaGeometry(snapshot.command);
    const heightContext=materials.hasSourceHeight;
    if(heightContext&&!query.sourceHeightContextReady){void query.prepareSourceHeightContext();return false;}
    const extended=materials.secondaryExtended;
    const maxOptical=Math.floor(Math.min(this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize)/GI_SCENE_RAY_BYTES);
    const opticalCapacity=mirror||glass?Math.min(width*height,maxOptical,Math.max(1,Math.ceil(width/16)*Math.ceil(height/16),this.opticalDemandCapacity)):0;
    const pathCapacity=glass?Math.min(opticalCapacity,Math.floor(this.device.limits.maxStorageBufferBindingSize/OPTICAL_CONTINUATION_STATE_BYTES),Math.max(1,Math.ceil(width/16)*Math.ceil(height/16),this.pathDemandCapacity)):0;
    if((mirror||glass)&&opticalCapacity<1)throw new RangeError("Device cannot admit one true optical continuation");
    const availableSpan=Math.min(materials.secondaryDirectSpanCapacity,materials.coverageDirectSpanCapacity,
      Math.floor(this.device.limits.maxStorageBufferBindingSize/Math.max(GI_SECONDARY_MATERIAL_BYTES*(extended?2:1),giSourceHeightHitBytes(1,heightContext))));
    if(availableSpan<1)throw new RangeError("Device cannot admit one actual optical event");
    const key=`${Number(extended)}/${Number(physical)}/${Number(mirror)}/${Number(glass)}/${Number(shadow)}/${Number(ordinary)}/${Number(csm)}`;
    const scratch=this.current;
    const availableCurrent=!!(scratch?.valid&&(!scratch.trace.zeroAlphaOnly||zeroAlpha)&&scratch.span<=availableSpan&&scratch.residualCapacity>=residualCapacity&&scratch.lightCapacity>=localCount&&scratch.extended===extended&&scratch.sourceHeight===heightContext&&this.readyKey===key&&this.readyPrograms&&(mirror===scratch.mirror)&&(glass===(scratch.glassCount>0))&&shadow===scratch.shadow);
    if(availableCurrent&&scratch!.opticalCapacity>=opticalCapacity&&scratch!.glassCount>=glassCount&&scratch!.pathCapacity>=pathCapacity&&scratch!.residualCapacity>=residualCapacity)return sourceReady;
    if(this.pending)return sourceReady&&availableCurrent;
    const lights=Math.max(localCount,scratch?.lightCapacity??0,4);
    const optical=mirror||glass?Math.max(opticalCapacity,scratch?.opticalCapacity??0):0;
    const paths=glass?Math.max(pathCapacity,scratch?.pathCapacity??0):0;
    let span=Math.max(1,Math.min(Math.max(optical,paths,residualCapacity),availableSpan));
    const quote=(n:number)=>IncidentScratch.bytes(n,lights,extended,heightContext,optical,glassCount,paths,residualCapacity)+GiExactTrace.allocationBytes(n,zeroAlpha);
    while(span>1&&quote(span)>this.governor.transportAvailableBytes)span=Math.max(1,Math.floor(span/2));
    if(quote(span)>this.governor.transportAvailableBytes)return sourceReady&&availableCurrent;
    const job=this.governor.createTransportOwner(quote(span),async()=>{
      const built=await pipelines(this.device,extended,physical,mirror,glass,shadow,ordinary,csm);
      const trace=await GiExactTrace.create(this.device,span,this.accounting,zeroAlpha);
      if(this.stopped){void trace.retire();return;}
      let next:IncidentScratch;
      try{next=new IncidentScratch(this.device,span,lights,extended,heightContext,optical,glassCount,paths,residualCapacity,mirror,shadow,trace,this.accounting);}catch(error){void trace.retire();throw error;}
      const old=this.current;this.current=next;this.readyPrograms=built;this.readyKey=key;
      if(old)void old.retire();
    });
    this.pending=job;void job.then(()=>{this.pending=null;this.wakeup?.();},error=>{this.failure=error;this.pending=null;this.wakeup?.();});
    return sourceReady&&availableCurrent;
  }
  encode(input:IncidentTransportInput):void{
    const {command,snapshot,width,height}=input;
    this.currentField=null;this.currentFinite=undefined;
    const scratch=this.current,psos=this.readyPrograms,query=snapshot.query,full=snapshot.fullMaterials;
    if(!scratch?.valid||!psos||!query||!full||snapshot.command!==command||!snapshot.standaloneReady||!snapshot.epochsConsistent||!full.materials.secondaryExact)
      throw new Error("Current true optical producer unavailable");
    const materials=full.materials;
    if(input.lights.activeLocalLightIds.length>scratch.lightCapacity||scratch.extended!==materials.secondaryExtended||scratch.sourceHeight!==materials.hasSourceHeight)
      throw new Error("Current optical material domain changed after preparation");
    const physical=input.physical;
    if(physical&&!input.environment?.ibl)throw new Error("Incident requires actual directional sky source");
    const sky=physical?input.environment!.ibl!:input.lights.authoredIbl;
    const envAtlas=sky.views.specular;
    const commandSeed=input.frameIndex>>>0;
    scratch.observe(command);
    const ep=new ArrayBuffer(INCIDENT_ENDPOINT_PARAMS_BYTES),ef=new Float32Array(ep),eu=new Uint32Array(ep);
    eu.set([scratch.span,input.lights.activeLocalLightIds.length,commandSeed,Number(input.solarEnabled&&physical)],0);
    ef.set([input.sunDirection[0]!,input.sunDirection[1]!,input.sunDirection[2]!,input.sunCosHalfAngle],4);ef[13]=input.sunTanAngularRadius;
    const tuples=input.lights.activeLocalLightIds;
    if(tuples.length){const words=Uint32Array.from(tuples);command.writeBuffer(scratch.localTuples,0,words.buffer,0,words.byteLength);}
    const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
    const t=(binding:number,resource:GPUTextureView|GPUSampler):GPUBindGroupEntry=>({binding,resource});
    const dispatch=(label:string,pipeline:GPUComputePipeline,entries:GPUBindGroupEntry[],x:number,y=1)=>{
      const pass=command.beginComputePass({label},label.startsWith("Optical/")?412:408);
      pass.setPipeline(pipeline);pass.setBindGroup(0,this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries}));pass.dispatchWorkgroups(x,y);pass.end();
    };
    const feedback=full.acquireVtQueryFeedback(command);
    const radiance=scratch.radiance;
    const resolve=(rays:GPUBuffer,rayCount:number,dispatchArgs:GPUBuffer,radianceBase:number,label:string,consume?:(first:number,n:number,argsOffset:number)=>void,usageEpoch=this.source.usageEpoch)=>{
    for(let first=0;first<rayCount;first+=scratch.span){
    const n=Math.min(scratch.span,rayCount-first),argsOffset=(first/scratch.span)*INCIDENT_DISPATCH_BYTES;
    eu[0]=n;eu[2]=(commandSeed+first+radianceBase)>>>0;eu[12]=(argsOffset+16)/4+3;command.writeBuffer(scratch.endpointParameters,0,ep,0,ep.byteLength);
    if(scratch.localRays!==rays)command.copyBufferToBuffer(rays,first*GI_SCENE_RAY_BYTES,scratch.localRays,0,n*GI_SCENE_RAY_BYTES);
    scratch.trace.trace(command,query,materials,scratch.localRays,scratch.hits,n,undefined,label+" geometry",dispatchArgs,argsOffset,argsOffset+16,materials.hasSourceHeight,feedback,true,{buffer:dispatchArgs,offset:argsOffset+32});
    command.clearBuffer(scratch.compatibility,0,n*GI_SCENE_MATERIAL_BYTES);
      command.clearBuffer(scratch.material,0,n*materials.secondaryRecordBytes);
    materials.encode(command,scratch.hits,scratch.compatibility,false,feedback,n,undefined,dispatchArgs,argsOffset,409,label,undefined,0,0,dispatchArgs,argsOffset+32,materials.hasSourceHeight,scratch.material);
    // Alpha replay's bounded partition still scans its admitted span; stale
    // un-dispatched endpoint states must never create a real visibility ray.
    const endpointPass=command.beginComputePass({label:label+"/source BRDF, one sampled light"},410);
    const actualSun=label==="World source residual"&&input.sunShadow&&psos.endpointSun;const endpoint=actualSun?actualSun:psos.endpoint;
    endpointPass.setPipeline(endpoint);endpointPass.setBindGroup(0,this.device.createBindGroup({layout:endpoint.getBindGroupLayout(0),entries:[b(0,scratch.endpointParameters),b(1,scratch.localRays),b(2,scratch.hits),b(3,scratch.material),b(4,input.lights.buffer_data),b(5,scratch.localTuples),b(6,scratch.visibilityRays),b(7,scratch.state),t(8,envAtlas),t(9,sky.sampler),...(physical?[b(10,input.environment!.parameters)]:[]),b(11,dispatchArgs),...(actualSun?[b(12,input.sunShadow!.constants),t(13,input.sunShadow!.atlas),t(14,this.sunCompareSampler)]:[])]}));endpointPass.dispatchWorkgroupsIndirect(dispatchArgs,argsOffset+16);endpointPass.end();
    // Reuse the exact same finite-segment visibility/Alpha service as the
    // primary direct-light estimator. No second closest hit/attribute solve.
    if(scratch.shadow){if(!this.visibility.encodeEndpoint(command,snapshot,scratch.visibilityRays,scratch.state,scratch.localRadiance,n,{buffer:dispatchArgs,offset:argsOffset+16}))throw new Error("Incident selected source visibility is not physically available");}
    else{
      const p=psos.endpointNoShadow!;const pass=command.beginComputePass({label:label+"/actual no-shadow endpoint"},410);pass.setPipeline(p);pass.setBindGroup(0,this.device.createBindGroup({layout:p.getBindGroupLayout(0),entries:[b(0,scratch.state),b(1,scratch.localRadiance)]}));pass.dispatchWorkgroupsIndirect(dispatchArgs,argsOffset+16);pass.end();
    }
    // Exact hit material stays exact. Only the same actual low-frequency
    // incident product already made by the world owner is reused.
    if(input.representativeMap&&psos.residual){
      const terminal=psos.residual.terminal,params=command.allocateTransientBufferAndLoad(Uint32Array.of(usageEpoch,n,0,0).buffer,GPUBufferUsage.UNIFORM);
      const pass=command.beginComputePass({label:label+"/shared physical terminal incident"},410);pass.setPipeline(terminal);pass.setBindGroup(0,this.device.createBindGroup({layout:terminal.getBindGroupLayout(0),entries:[b(0,params),b(1,scratch.localRays),b(2,scratch.hits),b(3,scratch.material),b(4,this.source.field),b(5,scratch.localRadiance),b(6,this.source.surfaces),b(7,this.source.hash),b(8,this.source.usage),t(9,sky.views.dfg),t(10,sky.sampler)]}));pass.dispatchWorkgroupsIndirect(dispatchArgs,argsOffset+16);pass.end();
    }
    if(consume)consume(first,n,argsOffset);
    else if(radiance&&scratch.localRadiance!==radiance)command.copyBufferToBuffer(scratch.localRadiance,0,radiance,(radianceBase+first)*OPTICAL_RESULT_BYTES,n*OPTICAL_RESULT_BYTES);
    }};
    if(input.representativeMap){
      if(!input.rt0||!input.rt1||!input.rt2||!input.closurePool)throw new Error("Actual current Native source product is unavailable");
      const sourceInput={...input,rt0:input.rt0,rt1:input.rt1,rt2:input.rt2,closurePool:input.closurePool};
      const residual=scratch.residual,program=psos.residual;
      if(!residual||!program)throw new Error("Actual source residual support unavailable");
      const resolveUnknown=(work:WorldSourceUnknownWork)=>{
          if(work.count>residual.capacity)throw new Error("Actual source partition exceeds precise residual capacity");
          command.clearBuffer(residual.header);
          const params=command.allocateTransientBufferAndLoad(Uint32Array.of(work.count,residual.capacity,scratch.span,work.updatesWordOffset).buffer,GPUBufferUsage.UNIFORM);
          const preciseRays=residual.capacity<=scratch.span?scratch.localRays:residual.rays;
          const compact=command.beginComputePass({label:"World source/compact necessary precise residual"},408);
          compact.setPipeline(program.compact);compact.setBindGroup(0,this.device.createBindGroup({layout:program.compact.getBindGroupLayout(0),entries:[b(0,params),b(1,work.work),b(2,work.rays),b(3,preciseRays),b(4,residual.indices),b(5,residual.header)]}));compact.dispatchWorkgroupsIndirect(work.args,0);compact.end();
          dispatch("World source/necessary precise dispatch",program.dispatch,[b(0,params),b(1,residual.header),b(2,residual.args),b(3,preciseRays)],Math.ceil(residual.capacity/scratch.span));
          resolve(preciseRays,residual.capacity,residual.args,0,work.finite?"Finite reflection residual":"World source residual",(first,n,argsOffset)=>{
            const scatterParams=command.allocateTransientBufferAndLoad(Uint32Array.of(first,n,work.updatesWordOffset,(argsOffset+16)/4+3).buffer,GPUBufferUsage.UNIFORM);
            const pass=command.beginComputePass({label:"World source/publish actual residual"},408);pass.setPipeline(program.scatter);pass.setBindGroup(0,this.device.createBindGroup({layout:program.scatter.getBindGroupLayout(0),entries:[b(0,scatterParams),b(1,work.work),b(2,residual.indices),b(3,scratch.localRadiance),b(4,scratch.hits),b(5,residual.args),b(6,work.hits),b(7,work.rays)]}));pass.dispatchWorkgroupsIndirect(residual.args,argsOffset+16);pass.end();
          },work.usageEpoch);
      };
      const product=this.source.encode({...sourceInput,screenHistory:input.primaryGather?.screenHistory(input,this.source),textureRevision:input.physicalEpoch.textureRevision,
        resolveShadowUnknown:scratch.shadow?work=>{
          if(work.count>residual.capacity)throw new Error("Actual source visibility partition exceeds residual capacity");
          command.clearBuffer(residual.header);
          const params=command.allocateTransientBufferAndLoad(Uint32Array.of(work.count,residual.capacity,scratch.span,0).buffer,GPUBufferUsage.UNIFORM);
          const shadowRays=residual.capacity<=scratch.span?scratch.visibilityRays:residual.rays;
          const compact=command.beginComputePass({label:"World source/compact unresolved selected light visibility"},408);
          compact.setPipeline(program.shadowCompact);compact.setBindGroup(0,this.device.createBindGroup({layout:program.shadowCompact.getBindGroupLayout(0),entries:[b(0,params),b(1,work.work),b(2,work.rays),b(3,shadowRays),b(4,residual.indices),b(5,residual.header),b(6,work.direct)]}));compact.dispatchWorkgroupsIndirect(work.args,16);compact.end();
          dispatch("World source/actual unresolved visibility dispatch",program.dispatch,[b(0,params),b(1,residual.header),b(2,residual.args),b(3,shadowRays)],Math.ceil(residual.capacity/scratch.span));
          for(let first=0;first<residual.capacity;first+=scratch.span){
            const n=Math.min(scratch.span,residual.capacity-first),argsOffset=(first/scratch.span)*INCIDENT_DISPATCH_BYTES;
            if(shadowRays!==scratch.visibilityRays)command.copyBufferToBuffer(shadowRays,first*GI_SCENE_RAY_BYTES,scratch.visibilityRays,0,n*GI_SCENE_RAY_BYTES);
            const sp=command.allocateTransientBufferAndLoad(Uint32Array.of(first,n,(argsOffset+16)/4+3,0).buffer,GPUBufferUsage.UNIFORM);
            let pass=command.beginComputePass({label:"World source/actual finite visibility state"},408);pass.setPipeline(program.shadowGather);pass.setBindGroup(0,this.device.createBindGroup({layout:program.shadowGather.getBindGroupLayout(0),entries:[b(0,sp),b(1,residual.indices),b(2,work.direct),b(3,scratch.state),b(4,residual.args)]}));pass.dispatchWorkgroupsIndirect(residual.args,argsOffset+16);pass.end();
            if(!this.visibility.encodeEndpoint(command,snapshot,scratch.visibilityRays,scratch.state,scratch.localRadiance,n,{buffer:residual.args,offset:argsOffset+16}))throw new Error("Actual world source selected visibility residual unavailable");
            pass=command.beginComputePass({label:"World source/publish actual selected visibility"},408);pass.setPipeline(program.shadowScatter);pass.setBindGroup(0,this.device.createBindGroup({layout:program.shadowScatter.getBindGroupLayout(0),entries:[b(0,sp),b(1,residual.indices),b(2,work.direct),b(3,scratch.localRadiance),b(4,residual.args)]}));pass.dispatchWorkgroupsIndirect(residual.args,argsOffset+16);pass.end();
          }
        }:undefined,
        resolveUnknown});
      if(!product)throw new Error("Actual world-source incident product unavailable");
      if(!input.primaryGather)throw new Error("Current View primary incident owner unavailable");
      const gathered=input.primaryGather.encode({...sourceInput,representativeMap:input.representativeMap},this.source,resolveUnknown);
      if(!gathered)throw new Error("Actual geometry-adaptive primary incident gather unavailable");
      this.currentField=gathered.field;
      if(input.finiteView&&input.finiteView.capacity>0){
        const finiteInput={...sourceInput,screenHistory:input.primaryGather.currentScreenField(this.source)};
        this.currentFinite=input.finiteView.encode(finiteInput,this.source,work=>this.source.resolveAngularConnections(finiteInput,work,resolveUnknown));
        if(!this.currentFinite)throw new Error("Actual finite optical View work unavailable after preparation");
      }
    }
    if(input.opticalMap){
      const o=scratch.optical,optical=psos.optical;
      if(!o||!optical||!radiance)throw new Error("Actual sparse delta transport missing current owner");
      const p=new ArrayBuffer(EXACT_OPTICAL_SETTINGS_BYTES),pf=new Float32Array(p),pu=new Uint32Array(p);
      pf.set(input.inverseViewProjection,0);pu.set([width,height,commandSeed,scratch.opticalCapacity],16);pf[20]=1e20;pu[21]=scratch.span;
      command.writeBuffer(o.params,0,p,0,p.byteLength);const w=new Uint32Array([0,0,0,0]);command.writeBuffer(o.weightParams,0,w.buffer,0,w.byteLength);
      const g=scratch.glass,glass=psos.glass;
      if(g&&glass){
        const d=input.glassBounds;if(!d||!input.glassMask)throw new Error("Optical primary bounds publication absent");
        const bp=new ArrayBuffer(OPTICAL_BOUNDS_PARAMS_BYTES),bf=new Float32Array(bp),bu=new Uint32Array(bp);bf.set(d.projection,0);bu.set([width,height,d.count,scratch.glassCount],16);
        const lo=[...d.cameraPosition],hi=[...d.cameraPosition],m=input.inverseViewProjection;
        for(const x of [-1,1])for(const y of [-1,1]){const v=[0,1,2,3].map(i=>m[i]!*x+m[4+i]!*y+m[8+i]!+m[12+i]!);if(!(Math.abs(v[3]!)>1e-20)||!v.every(Number.isFinite)){lo.fill(-3e38);hi.fill(3e38);continue;}for(let i=0;i<3;i++){const q=v[i]!/v[3]!;lo[i]=Math.min(lo[i]!,q);hi[i]=Math.max(hi[i]!,q);}}
        for(let i=0;i<3;i++){bf[20+i]=lo[i]!-Math.abs(lo[i]!)*1e-5-1e-4;bf[24+i]=hi[i]!+Math.abs(hi[i]!)*1e-5+1e-4;}
        command.writeBuffer(g.boundsParams,0,bp,0,bp.byteLength);const init=OPTICAL_BOUNDS_INITIAL_ARGS;command.writeBuffer(g.bounds,0,init.buffer as ArrayBuffer,0,init.byteLength);
        const groups=Math.ceil(d.count/64),gx=Math.min(Math.max(1,groups),this.device.limits.maxComputeWorkgroupsPerDimension);
        dispatch("Optical/actual conservative world bounds",glass.bounds,[b(0,g.boundsParams),b(1,d.slots),b(2,d.instances),b(3,d.bounds),b(4,d.optics),b(5,g.bounds)],gx,Math.max(1,Math.ceil(groups/gx)));
        const mask=command.beginRenderPass({label:"Optical/actual conservative near tile",colorAttachments:[],depthStencilAttachment:{view:input.glassMask,depthLoadOp:"clear",depthClearValue:0,depthStoreOp:"store"}},412);
        mask.setPipeline(glass.raster);mask.setBindGroup(0,this.device.createBindGroup({layout:glass.raster.getBindGroupLayout(0),entries:[b(0,g.bounds)]}));mask.drawIndirect(g.bounds,0);mask.end();
      }
      command.clearBuffer(o.header);
      dispatch("Optical/actual current demand",optical.demand,[b(0,o.params),t(2,input.depth),...(scratch.mirror?[t(1,input.rt2!),t(3,input.visibility),t(4,input.rt1!),t(5,input.reflectionLobes!)]:[]),t(6,input.opticalMap),b(7,o.rays),b(8,o.weights),b(9,o.header),...(input.glassMask?[t(10,input.glassMask)]:[])],Math.ceil(width/8),Math.ceil(height/8));
      this.observeOpticalDemand(command,scratch);
      dispatch("Optical/actual sparse dispatch",optical.dispatch,[b(0,o.params),b(1,o.header),b(2,o.args),b(3,o.rays)],Math.ceil(scratch.opticalCapacity/scratch.span));
      if(g&&glass){
        command.clearBuffer(radiance,0,scratch.opticalCapacity*16);command.clearBuffer(g.feedback);command.clearBuffer(g.emptyVolume);
        const pathParams=p.slice(0),pp=new Uint32Array(pathParams);pp[19]=scratch.pathCapacity;command.writeBuffer(g.dispatchParams,0,pathParams,0,pathParams.byteLength);
        const volume=snapshot.opticalVolumes;let next=g.path[0]!;
        for(let step=0;step<OPTICAL_MAX_EVENTS;step++){
          const initial=step===0,current=initial?null:g.path[(step-1)&1]!;next=g.path[step&1]!;
          const sourceRays=initial?o.rays:current!.rays,sourceHeader=initial?o.header:current!.header,sourceArgs=initial?o.args:current!.args,sourceCapacity=initial?scratch.opticalCapacity:scratch.pathCapacity;
          command.clearBuffer(next.header);
          const pipeline=initial?glass.initial:glass.next;
          resolve(sourceRays,sourceCapacity,sourceArgs,0,"Optical interface",(first,n,argsOffset)=>{
            const cp=new ArrayBuffer(OPTICAL_CONTINUATION_SETTINGS_BYTES),cf=new Float32Array(cp),cu=new Uint32Array(cp);cf.set(input.inverseViewProjection,0);
            cu.set([first,n,sourceCapacity,scratch.opticalCapacity],16);cu.set([0,commandSeed,step,volume?.serial??0],20);cu.set([width,height,scratch.pathCapacity,OPTICAL_MAX_EVENTS],24);cf[28]=1e20;
            command.writeBuffer(g.params,0,cp,0,cp.byteLength);
            const event=command.beginComputePass({label:"Optical/actual physical continuation"},412);event.setPipeline(pipeline);event.setBindGroup(0,this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[b(0,g.params),b(1,sourceHeader),b(2,scratch.localRays),b(3,scratch.hits),b(4,scratch.material),b(5,scratch.localRadiance),b(6,initial?o.weights:current!.states),b(7,volume?.buffer??g.emptyVolume),b(8,next.rays),b(9,next.states),b(10,next.header),b(11,radiance),...(initial?[b(12,g.bounds)]:[])]}));event.dispatchWorkgroupsIndirect(sourceArgs,argsOffset+16);event.end();
          });
          command.copyBufferToBuffer(next.header,0,g.feedback,step*16,16);
          if(step+1<OPTICAL_MAX_EVENTS)dispatch("Optical/actual continuation dispatch",optical.dispatch,[b(0,g.dispatchParams),b(1,next.header),b(2,next.args),b(3,next.rays)],Math.ceil(scratch.pathCapacity/scratch.span));
        }
        this.observePathDemand(command,scratch);
      }else{
        resolve(o.rays,scratch.opticalCapacity,o.args,0,"Optical delta");
        dispatch("Optical/actual endpoint spectral weight",optical.weight,[b(0,o.weights),b(1,radiance),b(2,o.header),b(3,o.weightParams)],Math.ceil(scratch.opticalCapacity/64));
      }
    }
  }
  product(representativeMap:GPUTexture,visibility:GPUTexture,opticalMap?:GPUTexture):IncidentDirectionalProduct{
    if(!this.currentField)throw new Error("Current world incident product unavailable");
    const received=opticalMap?this.current?.radiance??undefined:undefined;
    if(opticalMap&&!received)throw new Error("Current necessary optical product unavailable");
    return {representativeMap,visibility,field:this.currentField,...(this.currentFinite?{finiteRadiance:this.currentFinite}:{}),...(opticalMap?{opticalMap,received}: {})};
  }
  compositeGlass(command:GPUCommandContext,map:GPUTexture,hdr:GPUTexture,response:GPUTexture,preExposure:GPUBuffer):void{
    const s=this.current,glass=this.readyPrograms?.glass;if(!s?.optical||!s.radiance||!glass)throw new Error("No true current optical composite");
    s.observe(command);const pass=command.beginRenderPass({label:"Optical/actual glass replacement",colorAttachments:[{view:createNativeTextureView(hdr),loadOp:"load",storeOp:"store"},{view:createNativeTextureView(response),loadOp:"load",storeOp:"store"}]},413);
    pass.setPipeline(glass.composite);pass.setBindGroup(0,this.device.createBindGroup({layout:glass.composite.getBindGroupLayout(0),entries:[{binding:0,resource:createNativeTextureView(map)},{binding:1,resource:{buffer:s.radiance}},{binding:2,resource:{buffer:s.optical.weightParams}},{binding:3,resource:{buffer:preExposure}}]}));pass.draw(3);pass.end();
  }
  retire():void{
    this.stopped=true;this.source.destroy();this.currentField=null;this.currentFinite=undefined;
    const current=this.current,opticalRing=this.opticalDemandRing,pathRing=this.pathDemandRing;
    this.current=null;this.opticalDemandRing=null;this.pathDemandRing=null;
    if(current)void current.retire().then(()=>{opticalRing?.destroy();pathRing?.destroy();});else{opticalRing?.destroy();pathRing?.destroy();}
    this.readyPrograms=null;
  }
}

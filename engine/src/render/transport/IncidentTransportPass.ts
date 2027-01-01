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
import { INCIDENT_RECEIVER_TILE_SIZE, INCIDENT_RECEIVER_DIRECTIONS, INCIDENT_RECEIVER_SETTINGS_BYTES, INCIDENT_RECEIVER_TILE_BYTES, INCIDENT_RECEIVER_RESULT_BYTES, incidentReceiverBaseWgsl,incidentReceiverAssignWgsl,incidentReceiverGenerateWgsl, incidentReceiverReduceWgsl } from "../../shaders/transport/incident_receiver.js";
import { exactOpticalDemandWgsl, EXACT_OPTICAL_SETTINGS_BYTES, EXACT_OPTICAL_HEADER_BYTES, EXACT_OPTICAL_SPAN_DISPATCH_BYTES, EXACT_OPTICAL_DISPATCH_WGSL } from "../../shaders/transport/exact_optical_events.js";
import { opticalContinuationWgsl, OPTICAL_CONTINUATION_SETTINGS_BYTES, OPTICAL_CONTINUATION_STATE_BYTES } from "../../shaders/transport/optical_continuation.js";
import { OPTICAL_PRIMARY_BOUNDS_WGSL,OPTICAL_PRIMARY_BOUNDS_RASTER_WGSL,OPTICAL_PRIMARY_COMPOSITE_WGSL,OPTICAL_BOUNDS_HEADER_BYTES,OPTICAL_BOUNDS_RECORD_BYTES,OPTICAL_BOUNDS_PARAMS_BYTES,OPTICAL_BOUNDS_INITIAL_ARGS } from "../../shaders/transport/optical_primary_bounds.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import { INCIDENT_ENDPOINT_PARAMS_BYTES, INCIDENT_ENDPOINT_STATE_BYTES, incidentEndpointWgsl } from "../../shaders/transport/incident_endpoint.js";
import {INCIDENT_PATH_FACT_BYTES,INCIDENT_PRODUCT_PARAMS_BYTES,INCIDENT_WORK_PARAMS_BYTES,INCIDENT_PRODUCT_HASH_WGSL,INCIDENT_PRODUCT_DISPATCH_WGSL,INCIDENT_PRODUCT_ACCUMULATE_WGSL,incidentProductSelectionWgsl,incidentProductGatherWgsl,incidentProductScatterWgsl} from "../../shaders/transport/incident_sample_product.js";

interface IncidentPipelines {
  base:GPUComputePipeline;
  assign:GPUComputePipeline;
  generate:GPUComputePipeline;
  reduce:GPUComputePipeline;
  select:GPUComputePipeline;
  hash:GPUComputePipeline;
  accumulate:GPUComputePipeline;
  finalize:GPUComputePipeline;
  gather:GPUComputePipeline;
  scatter:GPUComputePipeline;
  endpoint:GPUComputePipeline;
  optical?:Readonly<{demand:GPUComputePipeline;dispatch:GPUComputePipeline;weight:GPUComputePipeline}>;
  endpointNoShadow?:GPUComputePipeline;
  glass?:Readonly<{bounds:GPUComputePipeline;raster:GPURenderPipeline;initial:GPUComputePipeline;next:GPUComputePipeline;composite:GPURenderPipeline}>;
}
const programs=new WeakMap<GPUDevice,Map<string,Promise<IncidentPipelines>>>();
function pipelines(device:GPUDevice,extended:boolean,physical:boolean,mirror:boolean,glass:boolean,shadow:boolean):Promise<IncidentPipelines>{
  let variants=programs.get(device);
  if(!variants){variants=new Map();programs.set(device,variants);}
  const key=`${Number(extended)}/${Number(physical)}/${Number(mirror)}/${Number(glass)}/${Number(shadow)}`;
  const cached=variants.get(key);if(cached)return cached;
  const compile=(label:string,code:string,entryPoint="main")=> PipelineCompilationQueue.forDevice(device).run(
    ()=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({label,code}),entryPoint}}),
    label,PipelineCompilationPriority.Material);
  const raster=(label:string,code:string,composite=false)=>PipelineCompilationQueue.forDevice(device).run(()=>{
    const module=device.createShaderModule({label,code});return device.createRenderPipelineAsync({label,layout:"auto",vertex:{module,entryPoint:composite?"vertex":"main"},primitive:{topology:"triangle-list"},...(composite?{fragment:{module,entryPoint:"fragment",targets:[{format:"rgba16float"},{format:"rgba8unorm"}]}}:{depthStencil:{format:"depth32float",depthWriteEnabled:true,depthCompare:"greater"}})});
  },label,PipelineCompilationPriority.Material);
  const result=Promise.all([
    compile("Incident/base actual geometric representatives",incidentReceiverBaseWgsl(mirror),"base"),
    compile("Incident/repair only unsupported geometric receivers",incidentReceiverAssignWgsl(mirror),"assign"),
    compile("Incident/actual physical directions",incidentReceiverGenerateWgsl(),"generate"),
    compile("Incident/directional integral reduction",incidentReceiverReduceWgsl(),"reduce"),
    compile("Incident/current physical product and dirty requests",incidentProductSelectionWgsl()),
    compile("Incident/current world anchors",INCIDENT_PRODUCT_HASH_WGSL),
    compile("Incident/accumulate physically current integral",INCIDENT_PRODUCT_ACCUMULATE_WGSL),
    compile("Incident/actual dirty transport dispatch",INCIDENT_PRODUCT_DISPATCH_WGSL),
    compile("Incident/gather only actual changed paths",incidentProductGatherWgsl(extended)),
    compile("Incident/publish actual updated physical paths",incidentProductScatterWgsl()),
    compile("Incident/actual source material and sampled light",incidentEndpointWgsl(extended,physical)),
    mirror||glass?Promise.all([compile("Optical/current actual demand",exactOpticalDemandWgsl(glass,mirror)),compile("Optical/actual dispatch",EXACT_OPTICAL_DISPATCH_WGSL),compile("Optical/qualified actual incident weight",EXACT_MIRROR_WEIGHT_WGSL)]).then(([demand,dispatch,weight])=>({demand,dispatch,weight})):Promise.resolve(undefined),
    shadow?Promise.resolve(undefined):compile("Incident/actual endpoint without shadow demand",ENDPOINT_NO_SHADOW_WGSL),
    glass?Promise.all([compile("Optical/conservative actual source bounds",OPTICAL_PRIMARY_BOUNDS_WGSL,"classify"),raster("Optical/conservative tile demand",OPTICAL_PRIMARY_BOUNDS_RASTER_WGSL),compile("Optical/actual first interface",opticalContinuationWgsl(true,extended,true)),compile("Optical/actual continuation",opticalContinuationWgsl(false,extended,true)),raster("Optical/current physical glass composite",OPTICAL_PRIMARY_COMPOSITE_WGSL,true)]).then(([bounds,raster,initial,next,composite])=>({bounds,raster,initial,next,composite})):Promise.resolve(undefined)
  ]).then(([base,assign,generate,reduce,select,hash,accumulate,finalize,gather,scatter,endpoint,optical,endpointNoShadow,glass])=>({base,assign,generate,reduce,select,hash,accumulate,finalize,gather,scatter,endpoint,optical,endpointNoShadow,glass}));
  variants.set(key,result);void result.catch(()=>{if(variants!.get(key)===result)variants!.delete(key);});return result;
}
// One actual GPU-generated dispatch record per physical reusable span.
// Triplets: 32-lane Native/MASK, 64-lane Core8/endpoint, one-workgroup gate.
const INCIDENT_DISPATCH_BYTES=48;
const INCIDENT_DEMAND_BYTES=48;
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
// Optical results occupy a tail of the actual incident radiance buffer.
// The material consumer needs only one additional sparse pixel index map,
// not another RGB product, weight buffer or separate world-query owner.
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
function laneCount(width:number,height:number):number{
  return Math.ceil(width/INCIDENT_RECEIVER_TILE_SIZE)*Math.ceil(height/INCIDENT_RECEIVER_TILE_SIZE)*INCIDENT_RECEIVER_DIRECTIONS;
}

/** The scene owns one actual directional transport product with two generations.
 * Current consumers read its physical results. Only admitted dirty work enters
 * the existing precise geometry/material/visibility service. */
type DirectionalBank=Readonly<{rays:GPUBuffer;receiver:GPUBuffer;summary:GPUBuffer;radiance:GPUBuffer;proposalPdf:GPUBuffer;facts:GPUBuffer;hash:GPUBuffer;statistics:GPUBuffer}>;
type PhysicalEpoch=Readonly<{geometry:string;geometryRevision:number;casterRevision:number;material:string;textureRevision:number;light:string;wind:boolean}>;
const hashCapacity=(directions:number)=>2**Math.ceil(Math.log2(Math.max(16,directions)));
class IncidentScratch extends GiGpuOwner {
  readonly banks:readonly DirectionalBank[];
  bankIndex=0;
  publishedIndex:number|null=null;
  publishedEpoch:PhysicalEpoch|null=null;
  readonly workHeader:GPUBuffer;
  readonly workQueue:GPUBuffer;
  readonly relightArgs:GPUBuffer;
  readonly productParameters:GPUBuffer;
  readonly workParameters:GPUBuffer;
  readonly dispatchParameters:GPUBuffer;
  get bank():DirectionalBank{return this.banks[this.bankIndex]!;}
  get previousBank():DirectionalBank{return this.banks[this.publishedIndex??(this.banks.length-1)]!;}
  get rays():GPUBuffer{return this.bank.rays;}
  get receiver():GPUBuffer{return this.bank.receiver;}
  get summary():GPUBuffer{return this.bank.summary;}
  get radiance():GPUBuffer{return this.bank.radiance;}
  get proposalPdf():GPUBuffer{return this.bank.proposalPdf;}
  beginProduct(command:GPUCommandContext,epoch:PhysicalEpoch):void{
    this.bankIndex=this.publishedIndex===null?0:1-this.publishedIndex;
    const next=this.bankIndex;
    // The graph consumes this bank before any subsequent View uses scratch.
    // Only a submitted physical world publication can become reusable.
    command.observeSubmission({submitted:()=>{if(this.valid){this.publishedIndex=next;this.publishedEpoch=epoch;}},aborted:()=>{},failed:()=>{this.publishedIndex=null;this.publishedEpoch=null;}});
  }
  readonly localRays:GPUBuffer;
  readonly localRadiance:GPUBuffer;
  readonly hits:GPUBuffer;
  readonly compatibility:GPUBuffer;
  readonly material:GPUBuffer;
  readonly visibilityRays:GPUBuffer;
  readonly state:GPUBuffer;
  readonly receiverDemand:GPUBuffer;
  readonly dispatchArgs:GPUBuffer;
  readonly receiverParameters:GPUBuffer;
  readonly endpointParameters:GPUBuffer;
  readonly localTuples:GPUBuffer;
  readonly optical:Readonly<{rays:GPUBuffer;weights:GPUBuffer;header:GPUBuffer;args:GPUBuffer;params:GPUBuffer;weightParams:GPUBuffer}>|null;
  readonly glass:Readonly<{bounds:GPUBuffer;boundsParams:GPUBuffer;emptyVolume:GPUBuffer;params:GPUBuffer;dispatchParams:GPUBuffer;feedback:GPUBuffer;path:readonly {rays:GPUBuffer;states:GPUBuffer;header:GPUBuffer;args:GPUBuffer}[]}>|null;
  static bytes(capacity:number,span:number,lights:number,extended:boolean,sourceHeight:boolean,optical:number,glassCount:number,pathCapacity:number,ordinary=true):number{
    const bank=capacity*(GI_SCENE_RAY_BYTES+INCIDENT_RECEIVER_RESULT_BYTES+4+INCIDENT_PATH_FACT_BYTES)+optical*INCIDENT_RECEIVER_RESULT_BYTES+capacity/INCIDENT_RECEIVER_DIRECTIONS*(INCIDENT_RECEIVER_TILE_BYTES+20)+hashCapacity(capacity)*4;
    return (ordinary?2:1)*bank + span*(GI_SCENE_RAY_BYTES+INCIDENT_RECEIVER_RESULT_BYTES)+
      capacity*8+16+INCIDENT_PRODUCT_PARAMS_BYTES+INCIDENT_WORK_PARAMS_BYTES+16+Math.ceil(capacity/span)*INCIDENT_DISPATCH_BYTES+
      span*(GI_SCENE_RAY_BYTES+GI_SCENE_MATERIAL_BYTES+GI_SECONDARY_MATERIAL_BYTES*(extended?2:1)+INCIDENT_ENDPOINT_STATE_BYTES)+
      giSourceHeightHitBytes(span,sourceHeight)+INCIDENT_RECEIVER_SETTINGS_BYTES+INCIDENT_ENDPOINT_PARAMS_BYTES+Math.max(16,lights*4)+INCIDENT_DEMAND_BYTES+Math.ceil(capacity/span)*INCIDENT_DISPATCH_BYTES+(optical>0?optical*80+EXACT_OPTICAL_SETTINGS_BYTES+EXACT_OPTICAL_HEADER_BYTES+16+Math.ceil(optical/span)*EXACT_OPTICAL_SPAN_DISPATCH_BYTES:0)+
      (glassCount>0?OPTICAL_BOUNDS_HEADER_BYTES+glassCount*OPTICAL_BOUNDS_RECORD_BYTES+OPTICAL_BOUNDS_PARAMS_BYTES+16+OPTICAL_CONTINUATION_SETTINGS_BYTES+EXACT_OPTICAL_SETTINGS_BYTES+OPTICAL_PATH_FEEDBACK_BYTES+2*(pathCapacity*(GI_SCENE_RAY_BYTES+OPTICAL_CONTINUATION_STATE_BYTES)+16+Math.ceil(pathCapacity/span)*EXACT_OPTICAL_SPAN_DISPATCH_BYTES):0);
  }
  constructor(device:GPUDevice,readonly capacity:number,readonly span:number,readonly lightCapacity:number,readonly extended:boolean,readonly sourceHeight:boolean,readonly opticalCapacity:number,readonly glassCount:number,readonly pathCapacity:number,readonly ordinary:boolean,readonly mirror:boolean,readonly shadow:boolean,readonly trace:GiExactTrace,accounting:ResourceAccounting){
    super(device,"Transport/directional incident",IncidentScratch.bytes(capacity,span,lightCapacity,extended,sourceHeight,opticalCapacity,glassCount,pathCapacity,ordinary),accounting);
    const s=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
    this.banks=Object.freeze(Array.from({length:ordinary?2:1},(_,i)=>Object.freeze({
      rays:this.allocate(`physical directional rays ${i}`,capacity*GI_SCENE_RAY_BYTES,s),
      receiver:this.allocate(`true physical world anchors ${i}`,capacity/INCIDENT_RECEIVER_DIRECTIONS*INCIDENT_RECEIVER_TILE_BYTES,s),
      summary:this.allocate(`physical directional integral ${i}`,capacity/INCIDENT_RECEIVER_DIRECTIONS*16,s),
      radiance:this.allocate(`physical directional radiance ${i}`,(capacity+opticalCapacity)*INCIDENT_RECEIVER_RESULT_BYTES,s),
      proposalPdf:this.allocate(`actual directional proposal densities ${i}`,capacity*4,s),
      facts:this.allocate(`physical path facts ${i}`,capacity*INCIDENT_PATH_FACT_BYTES,s),
      hash:this.allocate(`actual active world anchor index ${i}`,hashCapacity(capacity)*4,s),
      statistics:this.allocate(`current anchor sample counts ${i}`,capacity/INCIDENT_RECEIVER_DIRECTIONS*4,s),
    })));
    // Only actual closest surface queries require expanded hit attributes. Finite source visibility uses the common Core8 owner.
    this.hits=this.allocate("closest hit and later finite visibility",giSourceHeightHitBytes(span,sourceHeight),s);
    this.compatibility=this.allocate("native material routing",span*GI_SCENE_MATERIAL_BYTES,s);
    this.material=this.allocate("actual outgoing Native closures",span*GI_SECONDARY_MATERIAL_BYTES*(extended?2:1),s);
    this.visibilityRays=this.allocate("one finite sampled-light connection per endpoint",span*GI_SCENE_RAY_BYTES,s);
    this.state=this.allocate("outgoing contribution and visibility demand",span*INCIDENT_ENDPOINT_STATE_BYTES,s);
    this.receiverDemand=this.allocate("actual geometric representative demand",INCIDENT_DEMAND_BYTES,s);
    this.dispatchArgs=this.allocate("actual demand dispatch by physical span",Math.ceil(capacity/span)*INCIDENT_DISPATCH_BYTES,s|GPUBufferUsage.INDIRECT);
    this.workHeader=this.allocate("actual geometry and illumination changes",16,s);
    this.workQueue=this.allocate("actual dirty destination indices",capacity*8,s);
    this.relightArgs=this.allocate("actual illumination-only span dispatch",Math.ceil(capacity/span)*INCIDENT_DISPATCH_BYTES,s|GPUBufferUsage.INDIRECT);
    this.productParameters=this.allocate("current physical epoch and support",INCIDENT_PRODUCT_PARAMS_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
    this.workParameters=this.allocate("dirty physical span",INCIDENT_WORK_PARAMS_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
    this.dispatchParameters=this.allocate("actual dirty dispatch domain",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
    this.localRays=this.allocate("actual compact trace span",span*GI_SCENE_RAY_BYTES,s);
    this.localRadiance=this.allocate("actual compact source span radiance",span*INCIDENT_RECEIVER_RESULT_BYTES,s);
    this.receiverParameters=this.allocate("receiver parameters",INCIDENT_RECEIVER_SETTINGS_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
    this.endpointParameters=this.allocate("endpoint parameters",INCIDENT_ENDPOINT_PARAMS_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
    this.localTuples=this.allocate("complete active local light tuple domain",Math.max(16,lightCapacity*4),s);
    this.optical=opticalCapacity>0?Object.freeze({
      rays:this.allocate("actual sparse delta world requests",opticalCapacity*GI_SCENE_RAY_BYTES,s),
      weights:this.allocate("actual sparse delta spectral weights",opticalCapacity*16,s),
      header:this.allocate("actual sparse delta demand",EXACT_OPTICAL_HEADER_BYTES,s),
      args:this.allocate("actual sparse delta dispatch",Math.ceil(opticalCapacity/span)*EXACT_OPTICAL_SPAN_DISPATCH_BYTES,s|GPUBufferUsage.INDIRECT),
      params:this.allocate("sparse delta parameters",EXACT_OPTICAL_SETTINGS_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),
      weightParams:this.allocate("optical radiance tail base",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST)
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

/** Current view's directional samples, published by the same owner that
 * wrote its geometry representative map. No per-effect radiance copies. */
export interface IncidentDirectionalProduct {
  readonly representativeMap:GPUTexture;
  readonly rays:GPUBuffer;
  readonly receiver:GPUBuffer;
  readonly received:GPUBuffer;
  readonly summary:GPUBuffer;
  readonly proposalPdf:GPUBuffer;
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
  readonly visibility:GPUTextureView;
  readonly representativeMap?:GPUTextureView;
  readonly glassMask?:GPUTextureView;
  readonly glassBounds?:Readonly<{slots:GPUBuffer;instances:GPUBuffer;bounds:GPUBuffer;optics:GPUBuffer;count:number;projection:ArrayLike<number>;cameraPosition:readonly number[]}>;
  readonly opticalMap?:GPUTextureView;
}

/** Real finite sampled directional incident producer, not a recursive world
 * field. One physical nearest hit + one complete-domain sampled direct light
 * connection per requested direction. No cached camera RGB or source birth. */
export class IncidentTransportPass {
  private current:IncidentScratch|null=null;
  private pending:Promise<void>|null=null;
  private failure:unknown=null;
  private stopped=false;
  private readyPrograms:IncidentPipelines|null=null;
  private readyKey="";
  private demandCapacity=0;
  private demandSequence=0;
  private opticalDemandCapacity=0;
  private opticalDemandRing:GpuGeometryDemandReadbackRingV1|null=null;
  private pathDemandRing:GpuGeometryDemandReadbackRingV1|null=null;
  private pathDemandCapacity=0;
  private lastPath:Readonly<{requested:number;overflow:number;unknown:number;remaining:number}>|null=null;
  private lastOptical:Readonly<{requested:number;overflow:number;unknown:number}>|null=null;
  private demandRing:GpuGeometryDemandReadbackRingV1|null=null;
  private readonly demandInputs=new Map<number,Readonly<{base:number;capacity:number}>>();
  private lastDemand:Readonly<{requestedRepresentatives:number;residentRepresentatives:number;overflowRepresentatives:number;overflowPixels:number;nativeContextUnknown:number;maximumExtraPerTile:number;repairedPixels:number;physicalCompleteRepresentatives:number;physicalUnresolvedRepresentatives:number;actualGeometryDirections:number;actualRelightDirections:number;reusedDirections:number;positiveDirections:number}>|null=null;
  constructor(private readonly device:GPUDevice,private readonly accounting:ResourceAccounting,private readonly governor:GpuVramGovernor,private readonly visibility:PrimaryVisibilityPass,private readonly wakeup?:()=>void){}
  get demandEvidence(){return this.lastDemand;}
  get opticalDemandEvidence(){return this.lastOptical;}
  get opticalPathEvidence(){return this.lastPath;}
  private observeDemand(command:GPUCommandContext,scratch:IncidentScratch,base:number):void{
    // The readback is asynchronously fenced in the existing command. A full
    // slot does not collapse the physical domain; this view still writes its
    // exact current demand and unknown map entries on the GPU.
    const ring=this.demandRing??=new GpuGeometryDemandReadbackRingV1({device:this.device,bytesPerSlot:INCIDENT_DEMAND_BYTES});
    const serial=++this.demandSequence,slot=ring.encode(command.gpu_encoder,scratch.receiverDemand,serial,INCIDENT_DEMAND_BYTES);
    if(slot===undefined)return;
    this.demandInputs.set(serial,{base,capacity:scratch.capacity/INCIDENT_RECEIVER_DIRECTIONS});
    command.observeSubmission({submitted:fence=>{
      if(this.stopped){ring.cancel(slot);this.demandInputs.delete(serial);return;}
      ring.commit(slot);
      void fence.then(()=>this.stopped?[]:ring.poll(serial+1)).then(rows=>{
        if(this.stopped)return;
        for(const row of rows){const input=this.demandInputs.get(row.frameIndex);this.demandInputs.delete(row.frameIndex);
          try{if(!input)continue;const h=new Uint32Array(row.bytes),required=input.base+h[0]!;
            const resident=h[1]!+Math.min(h[0]!,Math.max(0,input.capacity-input.base));
            this.lastDemand=Object.freeze({requestedRepresentatives:h[0]!+h[1]!,residentRepresentatives:resident,overflowRepresentatives:h[2]!,overflowPixels:h[3]!,nativeContextUnknown:h[4]!,maximumExtraPerTile:h[5]!,repairedPixels:h[6]!-h[3]!,physicalCompleteRepresentatives:h[7]!,physicalUnresolvedRepresentatives:Math.max(0,resident-h[7]!),actualGeometryDirections:h[8]!,actualRelightDirections:h[9]!,reusedDirections:h[10]!,positiveDirections:h[11]!});
            const next=required*INCIDENT_RECEIVER_DIRECTIONS;
            if(next>this.demandCapacity){this.demandCapacity=next;if(next>scratch.capacity)this.wakeup?.();}
          }finally{ring.release(row.slotIndex);}
        }
      },error=>{if(!this.stopped){this.failure=error;this.wakeup?.();}});
    },aborted:()=>{ring.cancel(slot);this.demandInputs.delete(serial);},failed:()=>{ring.cancel(slot);this.demandInputs.delete(serial);}});
  }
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
  get pendingWork():Promise<void>|null{return this.pending;}

  prepare(snapshot:WorldSceneQuerySnapshot,width:number,height:number,localCount:number,physical:boolean,mirror=false,glassCount=0,ordinary=true,shadow=true):boolean{
    const glass=glassCount>0;
    if(this.stopped)return false;
    if(this.failure)throw this.failure;
    const query=snapshot.query,materials=snapshot.fullMaterials?.materials;
    if(!query||!snapshot.standaloneReady||!snapshot.epochsConsistent||!materials?.secondaryExact)return false;
    if(shadow&&!this.visibility.prepareEndpoint(snapshot))return false;
    const zeroAlpha=query.hasQualifiedZeroAlphaGeometry(snapshot.command);
    const heightContext=materials.hasSourceHeight;
    if(heightContext&&!query.sourceHeightContextReady){void query.prepareSourceHeightContext();return false;}
    const baseCount=ordinary?laneCount(width,height):4,extended=materials.secondaryExtended;
    const maximumCapacity=Math.floor(Math.min(this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize)/(Math.max(GI_SCENE_RAY_BYTES,INCIDENT_PATH_FACT_BYTES)*INCIDENT_RECEIVER_DIRECTIONS))*INCIDENT_RECEIVER_DIRECTIONS;
    if(baseCount>maximumCapacity)throw new RangeError("Current geometric representative base exceeds WebGPU binding domain");
    const count=Math.min(maximumCapacity,Math.max(baseCount,ordinary?this.demandCapacity:4));
    const opticalCapacity=mirror||glass?Math.min(width*height,Math.floor(this.device.limits.maxStorageBufferBindingSize/GI_SCENE_RAY_BYTES),Math.floor(this.device.limits.maxStorageBufferBindingSize/INCIDENT_RECEIVER_RESULT_BYTES)-count,Math.max(1,laneCount(width,height)/4,this.opticalDemandCapacity)):0;
    const pathCapacity=glass?Math.min(opticalCapacity,Math.floor(this.device.limits.maxStorageBufferBindingSize/OPTICAL_CONTINUATION_STATE_BYTES),Math.max(1,laneCount(width,height)/4,this.pathDemandCapacity)):0;
    if((mirror||glass)&&opticalCapacity<1)throw new RangeError("Device cannot admit one true optical continuation");
    const availableSpan=Math.min(materials.secondaryDirectSpanCapacity,materials.coverageDirectSpanCapacity,
      Math.floor(this.device.limits.maxStorageBufferBindingSize/Math.max(GI_SECONDARY_MATERIAL_BYTES*(extended?2:1),giSourceHeightHitBytes(1,heightContext))));
    if(availableSpan<INCIDENT_RECEIVER_DIRECTIONS)throw new RangeError("Device cannot admit even one complete physical directional tile");
    const key=`${Number(extended)}/${Number(physical)}/${Number(mirror)}/${Number(glass)}/${Number(shadow)}`;
    const scratch=this.current;
    const availableCurrent=!!(scratch?.valid&&(!scratch.trace.zeroAlphaOnly||zeroAlpha)&&scratch.capacity>=baseCount&&scratch.span<=availableSpan&&scratch.lightCapacity>=localCount&&scratch.extended===extended&&scratch.sourceHeight===heightContext&&this.readyKey===key&&this.readyPrograms&&(mirror===scratch.mirror)&&(glass===(scratch.glassCount>0))&&ordinary===scratch.ordinary&&shadow===scratch.shadow);
    if(availableCurrent&&scratch!.capacity>=count&&scratch!.opticalCapacity>=opticalCapacity&&scratch!.glassCount>=glassCount&&scratch!.pathCapacity>=pathCapacity)return true;
    if(this.pending)return availableCurrent;
    const capacity=ordinary?Math.max(count,scratch?.ordinary?scratch.capacity:0):4,lights=Math.max(localCount,scratch?.lightCapacity??0,4);
    const optical=mirror||glass?Math.max(opticalCapacity,scratch?.opticalCapacity??0):0;
    const paths=glass?Math.max(pathCapacity,scratch?.pathCapacity??0):0;
    let span=Math.max(4,Math.floor(Math.min(Math.max(capacity,optical,paths),availableSpan)/4)*4);
    const quote=(n:number)=>IncidentScratch.bytes(capacity,n,lights,extended,heightContext,optical,glassCount,paths,ordinary)+GiExactTrace.allocationBytes(n,zeroAlpha);
    // Classification counts the complete actual receiver domain even if
    // storage is temporarily insufficient. GPU feedback requests its real
    // capacity; no unsupported pixel can consume unrelated representative Li.
    while(span>INCIDENT_RECEIVER_DIRECTIONS&&quote(span)>this.governor.transportAvailableBytes)
      span=Math.max(INCIDENT_RECEIVER_DIRECTIONS,Math.floor(span/(2*INCIDENT_RECEIVER_DIRECTIONS))*INCIDENT_RECEIVER_DIRECTIONS);
    if(quote(span)>this.governor.transportAvailableBytes)return availableCurrent;
    const job=this.governor.createTransportOwner(quote(span),async()=>{
      const built=await pipelines(this.device,extended,physical,mirror,glass,shadow);
      const trace=await GiExactTrace.create(this.device,span,this.accounting,zeroAlpha);
      if(this.stopped){void trace.retire();return;}
      let next:IncidentScratch;
      try{next=new IncidentScratch(this.device,capacity,span,lights,extended,heightContext,optical,glassCount,paths,ordinary,mirror,shadow,trace,this.accounting);}catch(error){void trace.retire();throw error;}
        const old=this.current;this.current=next;this.readyPrograms=built;this.readyKey=key;
        if(old)void old.retire();
    });
    this.pending=job;void job.then(()=>{this.pending=null;this.wakeup?.();},error=>{this.failure=error;this.pending=null;this.wakeup?.();});
    return availableCurrent;
  }

  encode(input:IncidentTransportInput):void{
    const {command,snapshot,width,height}=input;
    const scratch=this.current,psos=this.readyPrograms,query=snapshot.query,full=snapshot.fullMaterials;
    if(!scratch?.valid||!psos||!query||!full||snapshot.command!==command||!snapshot.standaloneReady||!snapshot.epochsConsistent||!full.materials.secondaryExact)
      throw new Error("Current real incident producer unavailable");
    const materials=full.materials,count=scratch.capacity,tiles=Math.ceil(width/INCIDENT_RECEIVER_TILE_SIZE)*Math.ceil(height/INCIDENT_RECEIVER_TILE_SIZE);
    if((scratch.ordinary&&laneCount(width,height)>scratch.capacity)||input.lights.activeLocalLightIds.length>scratch.lightCapacity||scratch.extended!==materials.secondaryExtended||scratch.sourceHeight!==materials.hasSourceHeight)
      throw new Error("Current incident sample/material domain changed after preparation");
    const physical=input.physical;
    if(physical&&!input.environment?.ibl)throw new Error("Incident requires actual directional sky source");
    const sky=physical?input.environment!.ibl!:input.lights.authoredIbl;
    const envAtlas=sky.views.specular;
    const commandSeed=input.frameIndex>>>0;
    scratch.observe(command);
    const previousEpoch=scratch.publishedEpoch;
    const epoch:PhysicalEpoch={geometry:`${snapshot.epochs.leaseSerial}/${snapshot.epochs.addressEpoch}`,geometryRevision:snapshot.epochs.geometryRevision,casterRevision:input.physicalEpoch.casterRevision,material:`${input.physicalEpoch.materialIdentity}/${input.physicalEpoch.materialRevision}`,textureRevision:input.physicalEpoch.textureRevision,light:`${input.lights.publicationRevision}/${input.physicalEpoch.environmentRevision}/${input.physicalEpoch.sunRevision}/${input.physical}/${input.solarEnabled}/${input.sunDirection.join(",")}/${input.sunCosHalfAngle}`,wind:(snapshot.windQualification?.activeMaxDisplacement??0)>0};
    const epochSame=previousEpoch!==null&&previousEpoch.geometry===epoch.geometry&&!previousEpoch.wind&&!epoch.wind;
    const rigidMotion=epochSame&&previousEpoch!.geometryRevision!==epoch.geometryRevision&&previousEpoch!.casterRevision===epoch.casterRevision&&input.physicalEpoch.hasMovingInstances&&input.physicalEpoch.movingBounds!==null;
    const historyGeometry=epochSame&&previousEpoch!.casterRevision===epoch.casterRevision&&(previousEpoch!.geometryRevision===epoch.geometryRevision||rigidMotion);
    const historyMaterial=previousEpoch!==null&&previousEpoch.material===epoch.material;
    const historyLight=previousEpoch!==null&&previousEpoch.light===epoch.light;
    const historyTextureMap=previousEpoch!==null&&previousEpoch.textureRevision===epoch.textureRevision;
    if(scratch.ordinary)scratch.beginProduct(command,epoch);
    const rp=new ArrayBuffer(INCIDENT_RECEIVER_SETTINGS_BYTES),rf=new Float32Array(rp),ru=new Uint32Array(rp);
    rf.set(input.inverseViewProjection,0);ru.set([width,height,commandSeed,Math.ceil(width/INCIDENT_RECEIVER_TILE_SIZE)],16);rf[20]=1e20;ru[22]=scratch.capacity/INCIDENT_RECEIVER_DIRECTIONS;ru[23]=scratch.span;
    command.writeBuffer(scratch.receiverParameters,0,rp,0,rp.byteLength);
    const ep=new ArrayBuffer(INCIDENT_ENDPOINT_PARAMS_BYTES),ef=new Float32Array(ep),eu=new Uint32Array(ep);
    eu.set([count,input.lights.activeLocalLightIds.length,commandSeed,Number(input.solarEnabled&&physical)],0);
    ef.set([input.sunDirection[0]!,input.sunDirection[1]!,input.sunDirection[2]!,input.sunCosHalfAngle],4);
    const tuples=input.lights.activeLocalLightIds;
    if(tuples.length){const words=Uint32Array.from(tuples);command.writeBuffer(scratch.localTuples,0,words.buffer,0,words.byteLength);}
    const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
    const t=(binding:number,resource:GPUTextureView|GPUSampler):GPUBindGroupEntry=>({binding,resource});
    const common=scratch.ordinary?[b(0,scratch.receiverParameters),t(1,input.rt2!),t(2,input.depth),t(3,input.visibility),...(scratch.mirror?[t(10,input.rt0!),t(11,input.reflectionLobes!)]:[])]:[];
    const dispatch=(label:string,pipeline:GPUComputePipeline,entries:GPUBindGroupEntry[],x:number,y=1)=>{
      const pass=command.beginComputePass({label},label.startsWith("Optical/")?412:408);
      pass.setPipeline(pipeline);pass.setBindGroup(0,this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries}));pass.dispatchWorkgroups(x,y);pass.end();
    };
    if(scratch.ordinary&&input.representativeMap){
    command.clearBuffer(scratch.receiverDemand);command.clearBuffer(scratch.workHeader);command.clearBuffer(scratch.bank.hash);
    const pp=new ArrayBuffer(INCIDENT_PRODUCT_PARAMS_BYTES),pu=new Uint32Array(pp),pf=new Float32Array(pp);
    // Measured full ordinary candidate sampled at ~10Hz. Preserve this actual
    // wall-clock angular sampling cadence rather than repeat it on every
    // successful presentation. Any affected geometry/lighting is immediate.
    pu.set([count,Number(previousEpoch!==null),Math.floor(performance.now())>>>0,101],0);
    pu.set([Number(historyGeometry),Number(historyLight),Number(historyMaterial),Number(rigidMotion)],4);
    if(rigidMotion){pf.set(input.physicalEpoch.movingBounds!.min,8);pf.set(input.physicalEpoch.movingBounds!.max,12);}
    pu[16]=tiles;pu[17]=Number(historyTextureMap);command.writeBuffer(scratch.productParameters,0,pp,0,pp.byteLength);
    dispatch("Incident/base actual receivers",psos.base,[...common,b(5,scratch.receiver),b(8,scratch.receiverDemand)],Math.ceil(tiles/64));
    dispatch("Incident/repair only actual unsupported receivers",psos.assign,[...common,b(5,scratch.receiver),t(7,input.representativeMap!),b(8,scratch.receiverDemand)],Math.ceil(width/INCIDENT_RECEIVER_TILE_SIZE),Math.ceil(height/INCIDENT_RECEIVER_TILE_SIZE));
    dispatch("Incident/actual receiver directions",psos.generate,[b(0,scratch.receiverParameters),t(2,input.depth),b(4,scratch.rays),b(5,scratch.receiver),t(6,input.rt1!),b(7,scratch.proposalPdf),b(8,scratch.receiverDemand),t(9,input.reflectionLobes!)],Math.ceil(count/INCIDENT_RECEIVER_DIRECTIONS/64));
    const old=scratch.previousBank,now=scratch.bank;
    dispatch("Incident/retain physical results or compact actual changes",psos.select,[b(0,scratch.productParameters),b(1,now.receiver),b(2,now.rays),b(3,now.radiance),b(4,now.proposalPdf),b(5,now.facts),b(7,old.receiver),b(8,old.rays),b(9,old.radiance),b(10,old.proposalPdf),b(11,old.facts),b(13,old.hash),b(14,scratch.workQueue),b(15,scratch.workHeader),b(16,scratch.receiverDemand)],Math.ceil(count/INCIDENT_RECEIVER_DIRECTIONS/64));
    const spans=Math.ceil(count/scratch.span),dp=Uint32Array.of(count,scratch.span,spans,0);
    command.writeBuffer(scratch.dispatchParameters,0,dp.buffer,0,dp.byteLength);
    dispatch("Incident/dispatch actual dirty paths only",psos.finalize,[b(0,scratch.dispatchParameters),b(1,scratch.workHeader),b(2,scratch.dispatchArgs),b(3,scratch.relightArgs)],Math.ceil(spans/64));
    }
    const feedback=full.acquireVtQueryFeedback(command);
    const resolve=(rays:GPUBuffer|null,rayCount:number,dispatchArgs:GPUBuffer,radianceBase:number,label:string,consume?:(first:number,n:number,argsOffset:number)=>void,workMode?:0|1)=>{
    for(let first=0;first<rayCount;first+=scratch.span){
    const n=Math.min(scratch.span,rayCount-first),argsOffset=(first/scratch.span)*INCIDENT_DISPATCH_BYTES;
    eu[0]=n;eu[2]=(commandSeed+first+radianceBase)>>>0;eu[12]=(argsOffset+16)/4+3;command.writeBuffer(scratch.endpointParameters,0,ep,0,ep.byteLength);
    if(workMode!==undefined){
      const wp=Uint32Array.of(first,n,count,workMode,0,0,0,0);command.writeBuffer(scratch.workParameters,0,wp.buffer,0,wp.byteLength);
      const gather=command.beginComputePass({label:label+"/actual compact gather"},408),now=scratch.bank;
      gather.setPipeline(psos.gather);gather.setBindGroup(0,this.device.createBindGroup({layout:psos.gather.getBindGroupLayout(0),entries:[b(0,scratch.workParameters),b(1,scratch.workQueue),b(2,scratch.workHeader),b(3,now.rays),b(4,now.facts),b(6,scratch.localRays),b(7,scratch.hits),b(8,scratch.material),b(9,scratch.compatibility)]}));gather.dispatchWorkgroupsIndirect(dispatchArgs,argsOffset+16);gather.end();
    }else if(rays&&scratch.localRays!==rays)command.copyBufferToBuffer(rays,first*GI_SCENE_RAY_BYTES,scratch.localRays,0,n*GI_SCENE_RAY_BYTES);
    if(workMode!==1){
      scratch.trace.trace(command,query,materials,scratch.localRays,scratch.hits,n,undefined,label+" geometry",dispatchArgs,argsOffset,argsOffset+16,materials.hasSourceHeight,feedback,true,{buffer:dispatchArgs,offset:argsOffset+32});
    }else{
      // Material/lighting/residency change is not a geometric query. Decode
      // the original hit on its current retained source, not another ray.
      const pass=command.beginComputePass({label:label+"/retained true hit attributes"},409);
      query.encodeHitAttributes(command,scratch.localRays,scratch.hits,n,pass,0,0,dispatchArgs,argsOffset+16,materials.hasSourceHeight);
      pass.end();
    }
    if(workMode===undefined){command.clearBuffer(scratch.compatibility,0,n*GI_SCENE_MATERIAL_BYTES);
      command.clearBuffer(scratch.material,0,n*materials.secondaryRecordBytes); }
    materials.encode(command,scratch.hits,scratch.compatibility,false,feedback,n,undefined,dispatchArgs,argsOffset,409,label,undefined,0,0,dispatchArgs,argsOffset+32,materials.hasSourceHeight,scratch.material);
    // Alpha replay's bounded partition still scans its admitted span; stale
    // un-dispatched endpoint states must never create a real visibility ray.
    const endpointPass=command.beginComputePass({label:label+"/source BRDF, one sampled light"},410);
    endpointPass.setPipeline(psos.endpoint);endpointPass.setBindGroup(0,this.device.createBindGroup({layout:psos.endpoint.getBindGroupLayout(0),entries:[b(0,scratch.endpointParameters),b(1,scratch.localRays),b(2,scratch.hits),b(3,scratch.material),b(4,input.lights.buffer_data),b(5,scratch.localTuples),b(6,scratch.visibilityRays),b(7,scratch.state),t(8,envAtlas),t(9,sky.sampler),...(physical?[b(10,input.environment!.parameters)]:[]),b(11,dispatchArgs)]}));endpointPass.dispatchWorkgroupsIndirect(dispatchArgs,argsOffset+16);endpointPass.end();
    // Reuse the exact same finite-segment visibility/Alpha service as the
    // primary direct-light estimator. No second closest hit/attribute solve.
    if(scratch.shadow){if(!this.visibility.encodeEndpoint(command,snapshot,scratch.visibilityRays,scratch.state,scratch.localRadiance,n,{buffer:dispatchArgs,offset:argsOffset+16}))throw new Error("Incident selected source visibility is not physically available");}
    else{
      const p=psos.endpointNoShadow!;const pass=command.beginComputePass({label:label+"/actual no-shadow endpoint"},410);pass.setPipeline(p);pass.setBindGroup(0,this.device.createBindGroup({layout:p.getBindGroupLayout(0),entries:[b(0,scratch.state),b(1,scratch.localRadiance)]}));pass.dispatchWorkgroupsIndirect(dispatchArgs,argsOffset+16);pass.end();
    }
    if(consume)consume(first,n,argsOffset);
    else if(scratch.localRadiance!==scratch.radiance)command.copyBufferToBuffer(scratch.localRadiance,0,scratch.radiance,(radianceBase+first)*INCIDENT_RECEIVER_RESULT_BYTES,n*INCIDENT_RECEIVER_RESULT_BYTES);
    }};
    if(scratch.ordinary&&input.representativeMap){
    const scatter=(args:GPUBuffer)=>(_first:number,_n:number,argsOffset:number)=>{
      const now=scratch.bank,pass=command.beginComputePass({label:"Incident/publish changed physical results"},408);pass.setPipeline(psos.scatter);pass.setBindGroup(0,this.device.createBindGroup({layout:psos.scatter.getBindGroupLayout(0),entries:[b(0,scratch.workParameters),b(1,scratch.workQueue),b(2,scratch.workHeader),b(3,scratch.hits),b(5,scratch.localRadiance),b(6,scratch.visibilityRays),b(7,scratch.state),b(8,now.radiance),b(9,now.facts)]}));pass.dispatchWorkgroupsIndirect(args,argsOffset+16);pass.end();
    };
    resolve(null,count,scratch.dispatchArgs,0,"Incident/actual changed geometry",scatter(scratch.dispatchArgs),0);
    resolve(null,count,scratch.relightArgs,0,"Incident/actual changed physical source",scatter(scratch.relightArgs),1);
    dispatch("Incident/reduce directional integral once per actual receiver",psos.reduce,[b(0,scratch.receiverParameters),b(4,scratch.rays),b(5,scratch.receiver),b(6,scratch.radiance),b(7,scratch.summary),b(8,scratch.proposalPdf),b(9,scratch.receiverDemand)],Math.ceil(count/INCIDENT_RECEIVER_DIRECTIONS/64));
    const old=scratch.previousBank,now=scratch.bank;
    dispatch("Incident/accumulate only physically current angular integral",psos.accumulate,[b(0,scratch.productParameters),b(1,now.receiver),b(2,now.facts),b(3,now.summary),b(4,now.statistics),b(5,old.summary),b(6,old.statistics),b(7,scratch.receiverDemand)],Math.ceil(count/INCIDENT_RECEIVER_DIRECTIONS/64));
    dispatch("Incident/current physical world anchors",psos.hash,[b(0,scratch.receiver),b(1,scratch.bank.hash),b(2,scratch.productParameters),b(3,scratch.receiverDemand)],Math.ceil(count/INCIDENT_RECEIVER_DIRECTIONS/64));
    command.copyBufferToBuffer(scratch.workHeader,0,scratch.receiverDemand,32,16);
    this.observeDemand(command,scratch,tiles);
    }
    if(input.opticalMap){
      const o=scratch.optical,optical=psos.optical;
      if(!o||!optical)throw new Error("Actual sparse delta transport missing current owner");
      const p=new ArrayBuffer(EXACT_OPTICAL_SETTINGS_BYTES),pf=new Float32Array(p),pu=new Uint32Array(p);
      pf.set(input.inverseViewProjection,0);pu.set([width,height,commandSeed,scratch.opticalCapacity],16);pf[20]=1e20;pu[21]=scratch.span;
      command.writeBuffer(o.params,0,p,0,p.byteLength);const w=new Uint32Array([scratch.capacity,0,0,0]);command.writeBuffer(o.weightParams,0,w.buffer,0,w.byteLength);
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
        command.clearBuffer(scratch.radiance,scratch.capacity*16,scratch.opticalCapacity*16);command.clearBuffer(g.feedback);command.clearBuffer(g.emptyVolume);
        const pathParams=p.slice(0),pp=new Uint32Array(pathParams);pp[19]=scratch.pathCapacity;command.writeBuffer(g.dispatchParams,0,pathParams,0,pathParams.byteLength);
        const volume=snapshot.opticalVolumes;let next=g.path[0]!;
        for(let step=0;step<OPTICAL_MAX_EVENTS;step++){
          const initial=step===0,current=initial?null:g.path[(step-1)&1]!;next=g.path[step&1]!;
          const sourceRays=initial?o.rays:current!.rays,sourceHeader=initial?o.header:current!.header,sourceArgs=initial?o.args:current!.args,sourceCapacity=initial?scratch.opticalCapacity:scratch.pathCapacity;
          command.clearBuffer(next.header);
          const pipeline=initial?glass.initial:glass.next;
          resolve(sourceRays,sourceCapacity,sourceArgs,0,"Optical interface",(first,n,argsOffset)=>{
            const cp=new ArrayBuffer(OPTICAL_CONTINUATION_SETTINGS_BYTES),cf=new Float32Array(cp),cu=new Uint32Array(cp);cf.set(input.inverseViewProjection,0);
            cu.set([first,n,sourceCapacity,scratch.opticalCapacity],16);cu.set([scratch.capacity,commandSeed,step,volume?.serial??0],20);cu.set([width,height,scratch.pathCapacity,OPTICAL_MAX_EVENTS],24);cf[28]=1e20;
            command.writeBuffer(g.params,0,cp,0,cp.byteLength);
            const event=command.beginComputePass({label:"Optical/actual physical continuation"},412);event.setPipeline(pipeline);event.setBindGroup(0,this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[b(0,g.params),b(1,sourceHeader),b(2,scratch.localRays),b(3,scratch.hits),b(5,scratch.localRadiance),b(6,initial?o.weights:current!.states),b(7,volume?.buffer??g.emptyVolume),b(8,next.rays),b(9,next.states),b(10,next.header),b(11,scratch.radiance),...(initial?[b(12,g.bounds)]:[])]}));event.dispatchWorkgroupsIndirect(sourceArgs,argsOffset+16);event.end();
          });
          command.copyBufferToBuffer(next.header,0,g.feedback,step*16,16);
          if(step+1<OPTICAL_MAX_EVENTS)dispatch("Optical/actual continuation dispatch",optical.dispatch,[b(0,g.dispatchParams),b(1,next.header),b(2,next.args),b(3,next.rays)],Math.ceil(scratch.pathCapacity/scratch.span));
        }
        this.observePathDemand(command,scratch);
      }else{
        resolve(o.rays,scratch.opticalCapacity,o.args,scratch.capacity,"Optical delta");
        dispatch("Optical/actual endpoint spectral weight",optical.weight,[b(0,o.weights),b(1,scratch.radiance),b(2,o.header),b(3,o.weightParams)],Math.ceil(scratch.opticalCapacity/64));
      }
    }
    command.diagnostics?.hostFact("transport.incidentAllocatedDirections",count);
    if(this.lastDemand){command.diagnostics?.hostFact("transport.incidentPreviousRequestedRepresentatives",this.lastDemand.requestedRepresentatives);command.diagnostics?.hostFact("transport.incidentPreviousOverflowPixels",this.lastDemand.overflowPixels);}
  }
  product(representativeMap:GPUTexture,opticalMap?:GPUTexture):IncidentDirectionalProduct{
    const current=this.current;if(!current?.valid)throw new Error("Current directional incident product unavailable");
    return {representativeMap,rays:current.rays,receiver:current.receiver,received:current.radiance,summary:current.summary,proposalPdf:current.proposalPdf,...(opticalMap?{opticalMap}:{})};
  }
  compositeGlass(command:GPUCommandContext,map:GPUTexture,hdr:GPUTexture,response:GPUTexture,preExposure:GPUBuffer):void{
    const s=this.current,glass=this.readyPrograms?.glass;if(!s?.optical||!glass)throw new Error("No true current optical composite");
    s.observe(command);const pass=command.beginRenderPass({label:"Optical/actual glass replacement",colorAttachments:[{view:createNativeTextureView(hdr),loadOp:"load",storeOp:"store"},{view:createNativeTextureView(response),loadOp:"load",storeOp:"store"}]},413);
    pass.setPipeline(glass.composite);pass.setBindGroup(0,this.device.createBindGroup({layout:glass.composite.getBindGroupLayout(0),entries:[{binding:0,resource:createNativeTextureView(map)},{binding:1,resource:{buffer:s.radiance}},{binding:2,resource:{buffer:s.optical.weightParams}},{binding:3,resource:{buffer:preExposure}}]}));pass.draw(3);pass.end();
  }
  retire():void{this.stopped=true;const current=this.current,ring=this.demandRing,opticalRing=this.opticalDemandRing,pathRing=this.pathDemandRing;this.current=null;this.demandRing=null;this.opticalDemandRing=null;this.pathDemandRing=null;this.demandInputs.clear();if(current)void current.retire().then(()=>{ring?.destroy();opticalRing?.destroy();pathRing?.destroy();});else{ring?.destroy();opticalRing?.destroy();pathRing?.destroy();}this.readyPrograms=null;}
}

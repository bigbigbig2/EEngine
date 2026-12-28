import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GpuNativeMaterialPublication } from "../../gpu/GpuNativeMaterialPublication.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import {ForwardIncident,type ForwardIncidentInput} from "../gi/ForwardIncident.js";
import type {SecondaryTransport} from "../gi/SecondaryTransport.js";
import type { NativeSurfaceGeometry } from "./NativeSurface.js";
import type { ViewGeometryExecution } from "../ViewGeometryExecution.js";
import {
  VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET,
  VIEW_GEOMETRY_BIN_HEADER_WORDS,
  VIEW_GEOMETRY_BIN_WORDS
} from "../../gpu/ViewGeometryAbi.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { beginNativeComputePass, beginNativeRenderPass, recordNativeFact } from "../../devtools/NativeScopes.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import {
  NATIVE_OIT_LAYER_COUNT, nativeOitArenaLayout, NATIVE_OIT_SORT_WGSL,
  SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL,
  SEPARATE_TRANSLUCENCY_SORT_WGSL
} from "../../shaders/native/native_transparency.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import { LINEAR_REC2020_TO_REC709_WGSL } from "../../shaders/working_color.js";
import { lightingTermsCaptureArmed } from "../../devtools/LightingTermsCapture.js";
import { NATIVE_TEMPORAL_SEED_VIEW_BYTES } from "../../gpu/FinalPixelAbi.js";
import { GPU_INSTANCE_RECORD_STRIDE } from "../../gpu/GpuInstanceAbi.js";
import {
  NATIVE_SHARED_SHADOW_PARAMS_BINDING,
  NATIVE_SHARED_SHADOW_VOLUME_BINDING,
  SHARED_SHADOW_VOLUME_PARAMS_BYTES
} from "../../shaders/lighting/shared_shadow_volume.js";

interface NativeForwardIncidentDemand extends ForwardIncidentInput {
  readonly enabled:boolean;
  readonly directQualified:boolean;
  readonly qualification?:(result:Promise<boolean>)=>void;
}
export interface NativeTransparencyFrame {
  readonly geometry: NativeSurfaceGeometry;
  readonly publication: GpuNativeMaterialPublication;
  readonly capacity: number;
  readonly execution: ViewGeometryExecution;
  readonly camera: GPUBuffer;
  readonly preExposure: GPUBuffer;
  readonly frameIndex: number;
  readonly lightingDiagnostic: number;
  readonly worldToUnit: number;
  readonly depth: GPUTexture;
  readonly accumulation: GPUTexture;
  readonly reveal: GPUTexture;
  readonly nearColor: GPUTexture;
  readonly layers: GPUBuffer;
  readonly temporal?: {
    readonly receiver: GPUTexture;
    readonly depth: GPUTexture;
    readonly viewBuffer: GPUBuffer;
  };
  readonly lightingEntries: readonly GPUBindGroupEntry[];
  readonly forwardIncident?:NativeForwardIncidentDemand;
  readonly virtualFeedback?: GPUBuffer;
}
export interface NativeSeparateTranslucencyFrame {
  readonly geometry: NativeSurfaceGeometry;
  readonly publication: GpuNativeMaterialPublication;
  readonly capacity: number;
  readonly execution: ViewGeometryExecution;
  readonly camera: GPUBuffer;
  /** Optional unjittered projection * view (column-major mat4x4f) for 1.00x Post-TSR alignment. */
  readonly unjitteredViewProj?: Float32Array<ArrayBuffer>;
  readonly preExposure: GPUBuffer;
  readonly frameIndex: number;
  readonly lightingDiagnostic: number;
  readonly worldToUnit: number;
  readonly depth: GPUTexture;
  readonly colorTarget: GPUTexture;
  /** M6 §2.6 additive 3D velocity + variance MRT (`rgba16float`, internal res). */
  readonly velAccumTarget?: GPUTexture;
  /** M6 §2.6 hardware-max frontmost Reverse-Z depth MRT (`rg16float`, internal res). */
  readonly depthMaxTarget?: GPUTexture;
  /** NativeTemporalSeed view uniform for 3D motion-vector computation (`binding 16`). */
  readonly temporalViewBuffer?: GPUBuffer;
  /** True for < 1.00x offscreen target (clears to [0,0,0,1]); false for 1.00x/bypass load-in-place. */
  readonly clearTarget: boolean;
  readonly lightingEntries: readonly GPUBindGroupEntry[];
  readonly forwardIncident?:NativeForwardIncidentDemand;
  readonly virtualFeedback?: GPUBuffer;
}

export interface NativeSeparateCompositeFrame {
  readonly opaqueHdr: GPUTexture;
  readonly separateHdr: GPUTexture;
  readonly separateVelAccum?: GPUTexture;
  readonly separateDepthMax?: GPUTexture;
  readonly outputHdr: GPUTexture;
  /** Jitter offset in internal-resolution pixel units: [jitterX, jitterY]. */
  readonly jitterPx: readonly [number, number];
  /** Jitter delta in UV units (`(currJitter - prevJitter) / internalDims`) to unjitter 3D MV. */
  readonly jitterDeltaUv?: readonly [number, number];
  /** Pre-exposure and prior-exposure storage buffers for exposure-invariant R5 temporal stabilization. */
  readonly preExposure: GPUBuffer;
  readonly priorExposure: GPUBuffer;
  /** Optional unjittered view-projection matrix used only when `revert.m6-r5-motion-reproj` is armed. */
  readonly unjitteredViewProj?: Float32Array;
  /** True on cut, bypass, or temporal invalidation. */
  readonly resetHistory?: boolean;
}

export interface NativeRefractiveFrontGbufFrame {
  readonly geometry: NativeSurfaceGeometry;
  readonly publication: GpuNativeMaterialPublication;
  readonly capacity: number;
  readonly execution: ViewGeometryExecution;
  readonly camera: GPUBuffer;
  readonly preExposure: GPUBuffer;
  readonly frameIndex: number;
  readonly lightingDiagnostic: number;
  readonly worldToUnit: number;
  readonly opaqueDepth: GPUTexture;
  readonly glassGbuf: GPUTexture;
  /** Optional private rgba32uint optical surface data, same depth winner. */
  readonly glassOpticalClosure?:GPUTexture;
  readonly glassDepth: GPUTexture;
  readonly virtualFeedback?: GPUBuffer;
}

interface Allocation {
  readonly geometry: NativeSurfaceGeometry;
  readonly publication: GpuNativeMaterialPublication;
  readonly view: GPUBuffer;
  readonly parameters: GPUBuffer;
  readonly shadingView: GPUBuffer;
  readonly separateView: GPUBuffer;
  readonly separateParameters: GPUBuffer;
  readonly separateShadingView: GPUBuffer;
  readonly clearParams: GPUBuffer;
  readonly clearState: GPUBuffer;
  readonly clearIndirect: GPUBuffer;
  readonly routes: readonly GPUBuffer[];
  readonly inputs: readonly GPUBuffer[];
  readonly handles: readonly ResourceHandle[];
}

/** One native forward owner per View. Borrows exact resident geometry and the
 * bounded indexed packet from ViewGeometryExecution. All windows insert their
 * near layers before any window shades; each packet is consumed before reuse.
 * Commands scale with program/binding bins and the bounded packet windows. */
export class NativeTransparency {
  private state: Allocation | null = null;
  private readonly groups = new GpuBindGroupCache();
  private lastFence: Promise<void> = Promise.resolve();
  private readonly retired = new Set<Allocation>();
  private stopped = false;
  private forwardIncident:ForwardIncident|null=null;
  private oitDemand:{width:number;height:number;requested:number;allocated:number;observed:number;pending:boolean;observedFrame:number}|null=null;
  get exactOitDemandEvidence(){return this.oitDemand?{...this.oitDemand}:null;}

  readonly airSampler: GPUSampler;
  private readonly prepareClearLayers: PreparedComputePipeline;
  private readonly clearLayers: PreparedComputePipeline;
  private readonly sortLayers:PreparedComputePipeline;
  private neutralSharedShadowTex: GPUTexture | null = null;
  private neutralSharedShadowParams: GPUBuffer | null = null;
  private neutralSharedShadowEntries: readonly GPUBindGroupEntry[] | null = null;
  private compositeLayout: GPUBindGroupLayout | null = null;
  private compositePipeline: GPUComputePipeline | null = null;
  private compositeReady: Promise<void> | null = null;
  private compositeParamsBuffer: GPUBuffer | null = null;
  private readonly compositeParamsScratch = new ArrayBuffer(64);
  private readonly compositeParamsU32 = new Uint32Array(this.compositeParamsScratch);
  private readonly compositeParamsF32 = new Float32Array(this.compositeParamsScratch);
  private separateSortLayout: GPUBindGroupLayout | null = null;
  private separateSortPipeline: GPUComputePipeline | null = null;
  private separateSortBinsBuffer: GPUBuffer | null = null;
  private readonly separateSortBinsScratch = new Uint32Array(64);
  private separateHistory: readonly [GPUTexture, GPUTexture] | null = null;
  private separateDepthHistory: readonly [GPUTexture, GPUTexture] | null = null;
  private separateHistoryHandles: readonly ResourceHandle[] = [];
  private separateHistorySize: readonly [number, number] = [0, 0];
  private separateHistoryIndex: 0 | 1 = 0;
  private separateHistoryValid = false;
  private separatePrevViewProj: Float32Array | null = null;
  private separateFallbackVelAccum: GPUTexture | null = null;
  private separateFallbackDepthMax: GPUTexture | null = null;
  private separateFallbackSize: readonly [number, number] = [0, 0];
  private dummyTemporalViewBuffer: GPUBuffer | null = null;
  private dummySourceInstancesBuffer: GPUBuffer | null = null;
  private separateTermsPipeline: GPUComputePipeline | null = null;
  private separateTermsLayout: GPUBindGroupLayout | null = null;
  private separateTermsReady: Promise<void> | null = null;
  private lastSeparateTelemetry: {
    readonly alphaBlend: number;
    readonly cameraMotionFactor: number;
    readonly historyValid: boolean;
    readonly motionReprojActive: boolean;
    readonly t2Passthrough: boolean;
  } | null = null;

  /** Private exact A/B: original saturating allocator or proven no-wrap atomic reservation. */
  gateExactRequestCounter=true;
  get separateCompositeTelemetry() {
    return this.lastSeparateTelemetry;
  }
  constructor(private readonly graphics: GraphicsContext,private readonly secondaryTransport?:SecondaryTransport) {
    this.airSampler = graphics.samplers.obtain({ minFilter: "linear", magFilter: "linear" });
    const prepareLayout = graphics.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: 4, buffer: { type: "read-only-storage" } },
        { binding: 1, visibility: 4, buffer: { type: "uniform", minBindingSize: 16 } },
        { binding: 2, visibility: 4, buffer: { type: "storage" } },
        { binding: 3, visibility: 4, buffer: { type: "storage" } }
      ]
    });
    this.prepareClearLayers = new PreparedComputePipeline(graphics.device, {
      label: "Transparency/prepare conditional layer clear",
      layout: graphics.device.createPipelineLayout({ bindGroupLayouts: [prepareLayout] }),
      compute: {
        entryPoint: "main",
        module: graphics.device.createShaderModule({
          code: /* wgsl */ `
@group(0) @binding(0) var<storage, read> bin_control: array<u32>;
@group(0) @binding(1) var<uniform> clear_params: vec4u; // total_vec4_groups, max_x, 0, 0
@group(0) @binding(2) var<storage, read_write> clear_state: array<u32>;
@group(0) @binding(3) var<storage, read_write> indirect_args: array<u32>;
@compute @workgroup_size(1) fn main() {
  // The same immutable packet cut is replayed once for shade. Each HW
  // cluster draw has at most 128 triangles, one fragment per pixel per
  // triangle (single-sample raster). Sum actual packet counts safely.
  // A failed/uncertified packet keeps the original saturating allocator.
  let limit=0xfffffffeu/max(clear_params.z,1u)/128u;
  let previous=clear_state[1u];
  if(bin_control[0u]!=0u||previous>limit){clear_state[1u]=0xffffffffu;}
  else{let add=bin_control[2u];clear_state[1u]=select(previous+add,0xffffffffu,add>limit-previous);}
  clear_state[2u]=select(0u,1u,clear_state[1u]<=limit);
  if (bin_control[2u] != 0u && bin_control[0u] == 0u && clear_state[0u] == 0u) {
    clear_state[0u] = 1u;
    let groups = clear_params.x;
    let max_x = max(clear_params.y, 1u);
    let x = min(groups, max_x);
    let y = (groups + max_x - 1u) / max_x;
    indirect_args[0u] = x;
    indirect_args[1u] = y;
    indirect_args[2u] = 1u;
  } else {
    indirect_args[0u] = 0u;
    indirect_args[1u] = 0u;
    indirect_args[2u] = 0u;
  }
}`
        })
      }
    });
    const layout = graphics.device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: 4, buffer: { type: "storage" } },
        {binding:1,visibility:4,buffer:{type:"uniform",minBindingSize:16}}]
    });
    this.sortLayers=new PreparedComputePipeline(graphics.device,{
      label:"Transparency/actual fragment order",
      layout:graphics.device.createPipelineLayout({bindGroupLayouts:[layout]}),
      compute:{entryPoint:"main",module:graphics.device.createShaderModule({code:NATIVE_OIT_SORT_WGSL})}
    });
    this.clearLayers = new PreparedComputePipeline(graphics.device, {
      label: "Transparency/clear bounded layers vec4",
      layout: graphics.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: {
        entryPoint: "main",
        module: graphics.device.createShaderModule({
          code: /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> layers: array<vec4u>;
@group(0) @binding(1) var<uniform> clear_params:vec4u;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id: vec3u) {
  let index = id.y * 65535u * 256u + id.x;
  if (index < min(arrayLength(&layers),clear_params.w)) {
    layers[index] = vec4u(select(0u,0xffffffffu,index<clear_params.z));
  }
}`
        })
      }
    });
  }

  async preparePipelines(): Promise<void> {
    await Promise.all([
      this.prepareClearLayers.prepare(),
      this.clearLayers.prepare(),
      this.sortLayers.prepare(),
      this.prepareSeparatePipelines()
    ]);
  }

  async prepareSeparatePipelines(): Promise<void> {
    if (this.compositeReady !== null) {
      return this.compositeReady;
    }
    const device = this.graphics.device;
    const layout = device.createBindGroupLayout({
      label: "Transparency/separate composite layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 64 } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        {
          binding: 6,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { format: "rgba16float", access: "write-only" }
        },
        {
          binding: 7,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { format: "rgba16float", access: "write-only" }
        },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 10, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        {
          binding: 11,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { format: "r16float", access: "write-only" }
        },
        { binding: 12, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
      ]
    });
    this.compositeLayout = layout;
    const module = device.createShaderModule({
      label: "Transparency/separate composite shader",
      code: SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL
    });
    const sortLayout = device.createBindGroupLayout({
      label: "Transparency/separate sort layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 160 } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 256 } }
      ]
    });
    this.separateSortLayout = sortLayout;
    const sortModule = device.createShaderModule({
      label: "Transparency/separate sort shader",
      code: SEPARATE_TRANSLUCENCY_SORT_WGSL
    });
    this.compositeReady = Promise.all([
      PipelineCompilationQueue.forDevice(device)
        .run(
          () =>
            device.createComputePipelineAsync({
              label: "Transparency/separate composite",
              layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
              compute: { module, entryPoint: "cs_main" }
            }),
          "Transparency/separate composite",
          PipelineCompilationPriority.Material
        )
        .then((pipeline) => {
          this.compositePipeline = pipeline;
        }),
      PipelineCompilationQueue.forDevice(device)
        .run(
          () =>
            device.createComputePipelineAsync({
              label: "Transparency/separate sort",
              layout: device.createPipelineLayout({ bindGroupLayouts: [sortLayout] }),
              compute: { module: sortModule, entryPoint: "cs_sort" }
            }),
          "Transparency/separate sort",
          PipelineCompilationPriority.Material
        )
        .then((pipeline) => {
          this.separateSortPipeline = pipeline;
        })
    ]).then(() => undefined);
    return this.compositeReady;
  }

  private ensureNeutralSharedShadowEntries(): readonly GPUBindGroupEntry[] {
    if (this.neutralSharedShadowEntries !== null) {
      return this.neutralSharedShadowEntries;
    }
    this.neutralSharedShadowTex = this.graphics.device.createTexture({
      label: "Transparency/neutral SharedShadowVolume 1x1x1",
      size: [1, 1, 1],
      dimension: "3d",
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.neutralSharedShadowParams = this.graphics.device.createBuffer({
      label: "Transparency/neutral SharedShadowVolume params",
      size: SHARED_SHADOW_VOLUME_PARAMS_BYTES,
      usage: GPUBufferUsage.UNIFORM
    });
    this.neutralSharedShadowEntries = [
      {
        binding: NATIVE_SHARED_SHADOW_VOLUME_BINDING,
        resource: this.neutralSharedShadowTex.createView({ dimension: "3d" })
      },
      {
        binding: NATIVE_SHARED_SHADOW_PARAMS_BINDING,
        resource: { buffer: this.neutralSharedShadowParams }
      }
    ];
    return this.neutralSharedShadowEntries;
  }

  private ensureAllocation(
    geometry: NativeSurfaceGeometry,
    publication: GpuNativeMaterialPublication
  ): Allocation {
    const previous = this.state;
    if (
      !previous ||
      previous.publication !== publication ||
      previous.geometry.completion !== geometry.completion ||
      previous.geometry.residentClusters !== geometry.residentClusters ||
      previous.geometry.instances !== geometry.instances ||
      previous.geometry.sourceInstances !== geometry.sourceInstances ||
      previous.geometry.banks.length !== geometry.banks.length ||
      previous.geometry.banks.some((bank, index) => bank !== geometry.banks[index])
    ) {
      this.state = this.allocate(geometry, publication);
      if (previous) {
        this.retired.add(previous);
        void this.lastFence.then(() => this.release(previous));
      }
      this.groups.clear();
    }
    return this.state!;
  }

  /** Actual lit receiver route. Capture every admitted source fragment from the
   * same frozen geometry/coverage packet, evaluate world incident in this
   * command, then shade the matching record. Disabled and pending are distinct.
   * No opaque screen history is ever bound as a transparent receiver product. */
  private prepareForwardReceivers(command:GPUCommandContext,frame:NativeTransparencyFrame|NativeSeparateTranslucencyFrame,
    state:Allocation,order:"oit"|"separate"): {compose:boolean;lightingEntries:readonly GPUBindGroupEntry[]}{
    const device=this.graphics.device;
    const baseEntries=frame.lightingEntries.filter(e=>e.binding!==40&&e.binding!==41&&e.binding!==42);
    const routes=frame.publication.transparentRoutes.filter(route=>route.order===order&&!route.refractive&&!route.unlit);
    if(routes.length===0){frame.forwardIncident?.qualification?.(Promise.resolve(true));return {compose:false,lightingEntries:baseEntries};}
    const owner=this.forwardIncident??(this.forwardIncident=new ForwardIncident(this.graphics,this.secondaryTransport));
    const width=frame.depth.width,height=frame.depth.height,enabled=frame.forwardIncident?.enabled===true;
    const pending=(disabled:boolean)=>({compose:false,lightingEntries:[...baseEntries,...owner.pendingLightingEntries(command,width,height,frame.frameIndex,disabled,frame.forwardIncident?.indirectEnabled===true,frame.forwardIncident?.visibilityEnabled!==false)]});
    if(!enabled){frame.forwardIncident?.qualification?.(Promise.resolve(frame.forwardIncident?.directQualified!==false));return pending(true);}
    if(routes.some(r=>!r.receiver||!r.receiverCompose)){frame.forwardIncident?.qualification?.(Promise.resolve(false));return pending(false);}
    // Admission is based on the negotiated buffer/resource budget, not a
    // fixed prefix of visible receivers. The true full source cut gives a
    // conservative maximum demand; unserved fragments retain pending status.
    const requested=Math.min(Number.MAX_SAFE_INTEGER,width*height*Math.max(1,frame.capacity)*128);
    const captured=owner.beginFrame(command,width,height,frame.frameIndex,requested,frame.forwardIncident?.directQualified===true,frame.forwardIncident?.indirectEnabled===true,frame.forwardIncident?.visibilityEnabled!==false);
    if(!captured){frame.forwardIncident?.qualification?.(Promise.resolve(false));return pending(false);}
    const view=order==="oit"?state.view:state.separateView;
    const parameters=order==="oit"?state.parameters:state.separateParameters;
    const shadingView=order==="oit"?state.shadingView:state.separateShadingView;
    const lightingEntries=[...baseEntries,{binding:4,resource:{buffer:shadingView}},
      ...(baseEntries.some(e=>e.binding===NATIVE_SHARED_SHADOW_VOLUME_BINDING)?[]:this.ensureNeutralSharedShadowEntries())];
    frame.execution.encodePackets(command,()=>{
      const pass=beginNativeRenderPass(command,287,{label:"Transparency/actual lit receiver capture",colorAttachments:[],
        depthStencilAttachment:{view:createNativeTextureView(frame.depth),depthReadOnly:true}});
      for(const [bin,route] of frame.publication.transparentRoutes.entries()){
        if(route.order!==order||route.refractive||route.unlit||!route.receiver)continue;
        const descriptor=route.receiver,pipeline=frame.publication.receiverPipeline(bin);
        const lighting=descriptor.groups[1]!.map(layout=>{
          const entry=lightingEntries.find(e=>e.binding===layout.binding);
          if(!entry)throw new Error("Forward receiver missing actual lighting "+layout.binding);return entry;
        });
        pass.setBindGroup(1,this.groups.create(device,{layout:pipeline.layouts[1]!,entries:lighting}));
        const feedback=descriptor.groups[2]!.some(e=>e.binding===1);
        pass.setBindGroup(2,this.groups.create(device,{layout:pipeline.layouts[2]!,entries:[
          {binding:0,resource:{buffer:frame.publication.data}},{binding:5,resource:{buffer:frame.publication.transparentDirectory}},
          {binding:4,resource:{buffer:state.inputs[bin]!}},...(feedback?[{binding:1,resource:{buffer:frame.virtualFeedback!}}]:[])
        ]}));
        pass.setBindGroup(3,this.groups.create(device,{layout:pipeline.layouts[3]!,entries:descriptor.groups[3]!.length?route.materialEntries:[]}));
        for(let side=0;side<2;side++){
          const packetBin=2*bin+side,geometry=frame.geometry;
          const entries:GPUBindGroupEntry[]=[
            {binding:0,resource:{buffer:frame.execution.hwClusters}},{binding:2,resource:{buffer:geometry.residentClusters}},
            {binding:3,resource:{buffer:geometry.instances}},{binding:4,resource:{buffer:view}},
            ...(descriptor.groups[0]!.some(e=>e.binding===5)?[{binding:5,resource:{buffer:state.routes[packetBin]!}}]:[]),
            ...(descriptor.groups[0]!.some(e=>e.binding===6)?[{binding:6,resource:{buffer:frame.execution.binControl}}]:[]),
            ...geometry.banks.map((buffer,bank)=>({binding:7+bank,resource:{buffer}})),
            {binding:13,resource:createNativeTextureView(frame.depth)},{binding:14,resource:{buffer:parameters}},
            {binding:15,resource:{buffer:captured.arena}}
          ];
          pass.setBindGroup(0,this.groups.create(device,{layout:pipeline.layouts[0]!,entries}));
          const offset=(VIEW_GEOMETRY_BIN_HEADER_WORDS+packetBin*VIEW_GEOMETRY_BIN_WORDS+VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET)*4;
          if(order==="separate"&&side===1){pass.setPipeline(pipeline.pipelines[1]!);pass.drawIndirect(frame.execution.binControl,offset);pass.setPipeline(pipeline.pipelines[0]!);}
          else pass.setPipeline(pipeline.pipelines[side&1]!);
          pass.drawIndirect(frame.execution.binControl,offset);
        }
      }
      pass.end();
    });
    const encoding=owner.encode(command,captured,frame.forwardIncident!);
    if(!encoding.published){frame.forwardIncident?.qualification?.(Promise.resolve(false));return pending(false);}
    if(frame.forwardIncident?.qualification)frame.forwardIncident.qualification(owner.qualify(command,captured));
    return {compose:true,lightingEntries:[...baseEntries,...captured.lightingEntries]};
  }

  oitLayerBytes(width:number,height:number):number {
    const limits=this.graphics.device.limits,limit=Math.min(limits.maxBufferSize,limits.maxStorageBufferBindingSize);
    const initial=nativeOitArenaLayout(width,height,limit);
    let state=this.oitDemand;
    if(!state||state.width!==width||state.height!==height){
      state={width,height,requested:width*height*2,allocated:0,observed:0,pending:false,observedFrame:-1};this.oitDemand=state;
    }
    const budget=this.graphics.vram_governor.budgetBytes;
    // A bound same-size graph is reusable. A larger graph must fit actual
    // current headroom before the previous last-use fence, not just its delta.
    const headroom=budget===null?limit:Math.max(0,budget-this.graphics.resource_accounting.totalBytes);
    const admitted=Math.min(limit,Math.max(state.allocated,headroom));
    if(admitted<initial.headerWords*4)return Math.max(initial.legacyWords*4,state.allocated);
    return nativeOitArenaLayout(width,height,admitted,state.requested).bytes;
  }

  /** Actual same-fence asynchronous demand observation for the next frame.
   * It never controls the emitting GPU command or hides its pending status. */
  private observeExactOitDemand(command:GPUCommandContext,frame:NativeTransparencyFrame,capacity:number,headerOffset:number):void{
    const state=this.oitDemand;
    if(!state||state.width!==frame.depth.width||state.height!==frame.depth.height)return;
    const staging=command.device.createBuffer({label:"Transparency/current exact demand",size:8,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
    command.copyBufferToBuffer(frame.layers,headerOffset,staging,0,8);
    const cleanup=()=>staging.destroy();
    command.observeSubmission({
      submitted:fence=>{void fence.then(async()=>{
        try{
          await staging.mapAsync(GPUMapMode.READ);
          const words=new Uint32Array(staging.getMappedRange()),observed=words[0]!,pending=words[1]!==0;
          staging.unmap();
          if(this.stopped||this.oitDemand!==state||state.observedFrame>frame.frameIndex)return;
          state.observed=observed;state.pending=pending;state.observedFrame=frame.frameIndex;
          if(pending&&observed>capacity){
            // Monotonic bounded geometric headroom avoids a new graph for
            // each small raster count fluctuation. Exact count stays in receipt.
            state.requested=Math.max(state.requested,Math.min(0xffffffff,Math.ceil(observed*1.125)));
          }
        }catch{/* no fabricated demand */}finally{cleanup();}
      },cleanup);},aborted:cleanup,failed:cleanup
    });
  }

  encode(command: GPUCommandContext, frame: NativeTransparencyFrame): void {
    if (this.stopped || command.closed || frame.publication.transparentRoutes.length === 0) {
      throw new Error("Native transparency requires a live complete forward publication");
    }
    const device = this.graphics.device;
    if (
      !Number.isFinite(frame.worldToUnit) ||
      frame.worldToUnit <= 0 ||
      frame.accumulation.format !== "rgba32float" ||
      frame.reveal.format !== "r32float" ||
      frame.nearColor.format !== "rgba16float" ||
      frame.nearColor.width !== frame.depth.width ||
      frame.nearColor.height !== frame.depth.height ||
      frame.layers.size < frame.depth.width * frame.depth.height * NATIVE_OIT_LAYER_COUNT * 4 ||
      frame.depth.format !== "depth32float" ||
      frame.accumulation.width !== frame.depth.width ||
      frame.accumulation.height !== frame.depth.height ||
      frame.reveal.width !== frame.depth.width ||
      frame.reveal.height !== frame.depth.height
    ) {
      throw new RangeError("Native transparency requires matched FP32 targets, depth and world scale");
    }
    if (frame.temporal && (
      frame.temporal.receiver.format !== "rgba32float" ||
      frame.temporal.depth.format !== "depth32float" ||
      frame.temporal.receiver.width !== frame.depth.width ||
      frame.temporal.receiver.height !== frame.depth.height ||
      frame.temporal.depth.width !== frame.depth.width ||
      frame.temporal.depth.height !== frame.depth.height
    )) {
      throw new RangeError("Native transparent receiver requires matched motion/depth domains");
    }
    if (
      frame.publication.transparentRoutes.some(
        (route) => route.order === "oit" && !route.refractive && route.program.virtualTextures
      ) &&
      !frame.virtualFeedback
    ) {
      throw new Error("Native transparency requires the shared frame VT feedback writer");
    }
    const state = this.ensureAllocation(frame.geometry, frame.publication);
    const encoder = command.gpu_encoder;
    command.onFinished.addOne(() => {
      this.lastFence = command.gpuDone;
    });
    command.writeBuffer(
      state.parameters,
      0,
      new Float32Array([1, frame.worldToUnit, frame.frameIndex, frame.lightingDiagnostic]).buffer,
      0,
      16
    );
    command.writeBuffer(
      state.shadingView,
      0,
      new Uint32Array([frame.depth.width, frame.depth.height, frame.frameIndex, frame.lightingDiagnostic])
        .buffer,
      0,
      16
    );
    const pixels=frame.depth.width*frame.depth.height;
    const legacyWords=pixels*NATIVE_OIT_LAYER_COUNT;
    const headerWords=Math.ceil((legacyWords+4+pixels+Math.ceil(pixels/32))/4)*4;
    const exact=frame.layers.size>=headerWords*4;
    if(this.oitDemand?.width===frame.depth.width&&this.oitDemand.height===frame.depth.height)this.oitDemand.allocated=frame.layers.size;
    const clearWords=exact?headerWords:legacyWords;
    const vec4Groups = Math.ceil(clearWords / 4 / 256);
    command.writeBuffer(state.clearParams, 0, new Uint32Array([vec4Groups, 65535, legacyWords/4,clearWords/4]).buffer, 0, 16);
    // Empty packet frames still have a valid empty exact receipt. Headers reset
    // independently; no shaded fragment means resolve never consumes the heads.
    if(exact)encoder.clearBuffer(frame.layers,legacyWords*4,16);
    encoder.clearBuffer(state.clearState, 0, 16);
    encoder.copyBufferToBuffer(frame.preExposure, 0, state.parameters, 0, 4);
    encoder.copyBufferToBuffer(frame.camera, 384, state.view, 0, 64);
    encoder.copyBufferToBuffer(frame.camera, 128, state.view, 64, 64);
    encoder.copyBufferToBuffer(frame.camera, 240, state.view, 128, 12);
    const prepareClearPipeline = this.prepareClearLayers.requirePrepared();
    const clearPipeline = this.clearLayers.requirePrepared();
    let indirectDraws = 0;
    const forward=this.prepareForwardReceivers(command,frame,state,"oit");
    const phases = frame.temporal ? ["insert", "shade", "temporal"] : ["insert", "shade"];
    for (const phase of phases) {
      const insertion = phase === "insert";
      const temporal = phase === "temporal";
      frame.execution.encodePackets(command, (first) => {
        if (insertion) {
          // GPU-gated conditional clear: skips the 33 MiB layer clear completely when 0 transparent
          // triangles survive culling, and clears at most once with 128-bit vec4u stores otherwise.
          const prepPass = beginNativeComputePass(command, 349, {
            label: "Transparency/prepare conditional layer clear"
          });
          prepPass.setPipeline(prepareClearPipeline);
          prepPass.setBindGroup(
            0,
            this.groups.create(device, {
              layout: prepareClearPipeline.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: { buffer: frame.execution.binControl } },
                { binding: 1, resource: { buffer: state.clearParams } },
                { binding: 2, resource: { buffer: state.clearState } },
                { binding: 3, resource: { buffer: state.clearIndirect } }
              ]
            })
          );
          prepPass.dispatchWorkgroups(1);
          prepPass.end();

          const clear = beginNativeComputePass(command, 349, {
            label: "Transparency/clear bounded layers"
          });
          clear.setPipeline(clearPipeline);
          clear.setBindGroup(
            0,
            this.groups.create(device, {
              layout: clearPipeline.getBindGroupLayout(0),
              entries: [{ binding: 0, resource: { buffer: frame.layers } },{binding:1,resource:{buffer:state.clearParams}}]
            })
          );
          clear.dispatchWorkgroupsIndirect(state.clearIndirect, 0);
          clear.end();
        }
        const pass = beginNativeRenderPass(command, 287, {
          label: temporal ? "Transparency/temporal receiver" : insertion ? "Transparency/near layer insertion" : "Transparency/native layered shading",
          ...(temporal
            ? {
                colorAttachments: [{
                  view: createNativeTextureView(frame.temporal!.receiver),
                  loadOp: first ? ("clear" as const) : ("load" as const),
                  storeOp: "store" as const,
                  clearValue: [0, 0, 0, 0]
                }]
              }
            : insertion
            ? {
                colorAttachments: []
              }
            : {
                colorAttachments: [
                  {
                    view: createNativeTextureView(frame.accumulation),
                    loadOp: first ? "clear" : "load",
                    storeOp: "store",
                    clearValue: [0, 0, 0, 0]
                  },
                  {
                    view: createNativeTextureView(frame.reveal),
                    loadOp: first ? "clear" : "load",
                    storeOp: "store",
                    clearValue: [1, 1, 1, 1]
                  },
                  {
                    view: createNativeTextureView(frame.nearColor),
                    loadOp: first ? "clear" : "load",
                    storeOp: "store",
                    clearValue: [0, 0, 0, 0]
                  }
                ]
              }),
          depthStencilAttachment: temporal
            ? {
                view: createNativeTextureView(frame.temporal!.depth),
                depthLoadOp: first ? "clear" : "load",
                depthStoreOp: "store",
                depthClearValue: 0
              }
            : { view: createNativeTextureView(frame.depth), depthReadOnly: true }
        });
        for (const [bin, route] of frame.publication.transparentRoutes.entries()) {
          if (route.order !== "oit" || route.refractive) {
            continue;
          }
          const compose=!temporal&&!insertion&&forward.compose&&route.receiverCompose!==undefined;
          const compiled = temporal ? frame.publication.temporalPipeline(bin) : insertion
            ? frame.publication.insertionPipeline(bin)
            : compose?frame.publication.receiverComposePipeline(bin):frame.publication.forwardPipeline(bin);
          const hasSharedShadow = forward.lightingEntries.some(
            (entry) => entry.binding === NATIVE_SHARED_SHADOW_VOLUME_BINDING
          );
          const lightingEntries = [
            ...forward.lightingEntries,
            { binding: 4, resource: { buffer: state.shadingView } },
            ...(hasSharedShadow ? [] : this.ensureNeutralSharedShadowEntries())
          ];
          const descriptor = temporal ? route.temporal! : insertion ? route.insertion! : compose?route.receiverCompose!:route.descriptor;
          const lighting = descriptor.groups[1]!.map((layout) => {
            const entry = lightingEntries.find((entry) => entry.binding === layout.binding);
            if (!entry) {
              throw new Error(`Native transparency missing lighting binding ${layout.binding}`);
            }
            return entry;
          });
          pass.setBindGroup(
            1,
            this.groups.create(device, { layout: compiled.layouts[1]!, entries: lighting })
          );
          const needsFeedback = descriptor.groups[2]!.some((entry) => entry.binding === 1);
          pass.setBindGroup(
            2,
            this.groups.create(device, {
              layout: compiled.layouts[2]!,
              entries: [
                { binding: 0, resource: { buffer: frame.publication.data } },
                { binding: 5, resource: { buffer: frame.publication.transparentDirectory } },
                { binding: 4, resource: { buffer: state.inputs[bin]! } },
                ...(needsFeedback
                  ? [{ binding: 1, resource: { buffer: frame.virtualFeedback! } }]
                  : [])
              ]
            })
          );
          const phaseMaterialEntries =
            descriptor.groups[3]!.length > 0 ? route.materialEntries : [];
          pass.setBindGroup(
            3,
            this.groups.create(device, { layout: compiled.layouts[3]!, entries: phaseMaterialEntries })
          );
          const needsLayers = descriptor.groups[0]!.some((entry) => entry.binding === 15);
          const needsRouteUniform = descriptor.groups[0]!.some((entry) => entry.binding === 5);
          const needsBinControl = descriptor.groups[0]!.some((entry) => entry.binding === 6);
          for (let partition = 0; partition < 2; partition++) {
            pass.setPipeline(compiled.pipelines[partition & 1]!);
            const geometry = frame.geometry;
            const packetBin = bin * 2 + partition;
            const entries: GPUBindGroupEntry[] = [
              { binding: 0, resource: { buffer: frame.execution.hwClusters } },
              { binding: 2, resource: { buffer: geometry.residentClusters } },
              { binding: 3, resource: { buffer: geometry.instances } },
              { binding: 4, resource: { buffer: state.view } },
              ...(needsRouteUniform ? [{ binding: 5, resource: { buffer: state.routes[packetBin]! } }] : []),
              ...(needsBinControl ? [{ binding: 6, resource: { buffer: frame.execution.binControl } }] : []),
              ...geometry.banks.map((buffer, bank) => ({ binding: 7 + bank, resource: { buffer } })),
              { binding: 13, resource: createNativeTextureView(frame.depth) },
              { binding: 14, resource: { buffer: state.parameters } },
              ...(needsLayers ? [{ binding: 15, resource: { buffer: frame.layers } }] : []),
              ...(temporal
                ? [
                    { binding: 16, resource: { buffer: frame.temporal!.viewBuffer } },
                    { binding: 17, resource: { buffer: geometry.sourceInstances! } }
                  ]
                : [])
            ];
            pass.setBindGroup(0, this.groups.create(device, { layout: compiled.layouts[0]!, entries }));
            pass.drawIndirect(
              frame.execution.binControl,
              (VIEW_GEOMETRY_BIN_HEADER_WORDS + packetBin * VIEW_GEOMETRY_BIN_WORDS + VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET) * 4
            );
            indirectDraws++;
          }
        }
        pass.end();
      });
      // All insertion packets are now known; same-command proof, no CPU
      // readback or partial-prefix admission. Uncertified cases keep CAS.
      if(insertion&&exact&&this.gateExactRequestCounter)encoder.copyBufferToBuffer(state.clearState,8,frame.layers,(legacyWords+2)*4,4);
    }
    if(exact){
      const p=this.sortLayers.requirePrepared();
      const pass=beginNativeComputePass(command,349,{label:"Transparency/actual fragment order"});
      pass.setPipeline(p);
      pass.setBindGroup(0,this.groups.create(device,{layout:p.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:frame.layers}},{binding:1,resource:{buffer:state.clearParams}}]}));
      const groups=Math.ceil(pixels/64),x=Math.min(65535,groups);
      pass.dispatchWorkgroups(x,Math.ceil(groups/65535));pass.end();
      this.observeExactOitDemand(command,frame,Math.floor((frame.layers.size/4-headerWords)/8),legacyWords*4);
    }
    recordNativeFact(encoder, "transparency.routes", frame.publication.transparentRoutes.length);
    recordNativeFact(encoder, "transparency.indirectDraws", indirectDraws);
    recordNativeFact(
      encoder,
      "transparency.attachmentBytes",
      frame.depth.width * frame.depth.height * (28 + (frame.temporal ? 20 : 0)) + frame.layers.size
    );
  }

  /**
   * Wave 5.3 Post-TSR Single-Pass Separate Translucency (`rgba16float`, 0 B OIT, 100% Early-Z).
   * Single-sided bins draw with `cullMode: "back"`; double-sided bins self-sort hollow shells in
   * the SAME RenderPass (`cullMode: "front"` inner backfaces -> `cullMode: "back"` outer frontfaces).
   */
  encodeSeparateTranslucency(
    command: GPUCommandContext,
    frame: NativeSeparateTranslucencyFrame
  ): void {
    if (this.stopped || command.closed || !frame.publication.hasSeparateTranslucencyRoutes) {
      return;
    }
    const device = this.graphics.device;
    if (
      !Number.isFinite(frame.worldToUnit) ||
      frame.worldToUnit <= 0 ||
      frame.colorTarget.format !== "rgba16float" ||
      frame.depth.format !== "depth32float" ||
      frame.colorTarget.width !== frame.depth.width ||
      frame.colorTarget.height !== frame.depth.height
    ) {
      throw new RangeError(
        "Separate translucency requires matched rgba16float target, depth32float, and world scale"
      );
    }
    if (
      frame.publication.transparentRoutes.some(
        (route) => route.order === "separate" && !route.refractive && route.program.virtualTextures
      ) &&
      !frame.virtualFeedback
    ) {
      throw new Error("Separate translucency requires the shared frame VT feedback writer");
    }
    const state = this.ensureAllocation(frame.geometry, frame.publication);
    const encoder = command.gpu_encoder;
    command.onFinished.addOne(() => {
      this.lastFence = command.gpuDone;
    });
    command.writeBuffer(
      state.separateParameters,
      0,
      new Float32Array([1, frame.worldToUnit, frame.frameIndex, frame.lightingDiagnostic]).buffer,
      0,
      16
    );
    command.writeBuffer(
      state.separateShadingView,
      0,
      new Uint32Array([frame.depth.width, frame.depth.height, frame.frameIndex, frame.lightingDiagnostic])
        .buffer,
      0,
      16
    );
    encoder.copyBufferToBuffer(frame.preExposure, 0, state.separateParameters, 0, 4);
    if (frame.unjitteredViewProj !== undefined) {
      command.writeBuffer(
        state.separateView,
        0,
        frame.unjitteredViewProj.buffer,
        frame.unjitteredViewProj.byteOffset,
        64
      );
    } else {
      encoder.copyBufferToBuffer(frame.camera, 384, state.separateView, 0, 64);
    }
    encoder.copyBufferToBuffer(frame.camera, 128, state.separateView, 64, 64);
    encoder.copyBufferToBuffer(frame.camera, 240, state.separateView, 128, 12);

    const forward=this.prepareForwardReceivers(command,frame,state,"separate");
    const hasSharedShadow = forward.lightingEntries.some(
      (entry) => entry.binding === NATIVE_SHARED_SHADOW_VOLUME_BINDING
    );
    const lightingEntries = [
      ...forward.lightingEntries,
      { binding: 4, resource: { buffer: state.separateShadingView } },
      ...(hasSharedShadow ? [] : this.ensureNeutralSharedShadowEntries())
    ];

    let velAccumTex = frame.velAccumTarget;
    let depthMaxTex = frame.depthMaxTarget;
    if (velAccumTex === undefined || depthMaxTex === undefined) {
      const fb = this.ensureSeparateFallbackMrts(frame.colorTarget.width, frame.colorTarget.height);
      velAccumTex ??= fb.velAccum;
      depthMaxTex ??= fb.depthMax;
    }
    const temporalViewBuf = frame.temporalViewBuffer ?? this.ensureDummyTemporalViewBuffer();
    const sourceInstBuf = frame.geometry.sourceInstances ?? this.ensureDummySourceInstancesBuffer();

    let sortBinCount = 0;
    for (const [bin, route] of frame.publication.transparentRoutes.entries()) {
      if (route.order !== "separate" || route.refractive) {
        continue;
      }
      if (sortBinCount + 2 <= 63) {
        this.separateSortBinsScratch[1 + sortBinCount++] = bin * 2;
        this.separateSortBinsScratch[1 + sortBinCount++] = bin * 2 + 1;
      }
    }
    this.separateSortBinsScratch[0] = sortBinCount;
    if (sortBinCount > 0) {
      if (this.separateSortBinsBuffer === null) {
        this.separateSortBinsBuffer = device.createBuffer({
          label: "Transparency/separate sort bins",
          size: 256,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        });
      }
      command.writeBuffer(this.separateSortBinsBuffer, 0, this.separateSortBinsScratch.buffer, 0, 256);
    }

    let indirectDraws = 0;
    let separateRoutes = 0;
    frame.execution.encodePackets(command, (first) => {
      if (
        sortBinCount > 0 &&
        this.separateSortPipeline !== null &&
        this.separateSortLayout !== null &&
        this.separateSortBinsBuffer !== null
      ) {
        const sortPass = beginNativeComputePass(command, 369, {
          label: "Transparency/separate sort"
        });
        sortPass.setPipeline(this.separateSortPipeline);
        sortPass.setBindGroup(
          0,
          this.groups.create(device, {
            layout: this.separateSortLayout,
            entries: [
              { binding: 0, resource: { buffer: frame.execution.hwClusters } },
              { binding: 1, resource: { buffer: frame.execution.binControl } },
              { binding: 2, resource: { buffer: frame.geometry.residentClusters } },
              { binding: 3, resource: { buffer: frame.geometry.instances } },
              { binding: 4, resource: { buffer: state.separateView } },
              { binding: 5, resource: { buffer: this.separateSortBinsBuffer } }
            ]
          })
        );
        sortPass.dispatchWorkgroups(sortBinCount);
        sortPass.end();
      }
      const pass = beginNativeRenderPass(command, 369, {
        label: "Transparency/separate translucency",
        colorAttachments: [
          {
            view: createNativeTextureView(frame.colorTarget),
            loadOp: first && frame.clearTarget ? "clear" : "load",
            storeOp: "store",
            clearValue: [0, 0, 0, 1]
          },
          {
            view: createNativeTextureView(velAccumTex),
            loadOp: first ? "clear" : "load",
            storeOp: "store",
            clearValue: [0, 0, 0, 0]
          },
          {
            view: createNativeTextureView(depthMaxTex),
            loadOp: first ? "clear" : "load",
            storeOp: "store",
            clearValue: [0, 0, 0, 0]
          }
        ],
        depthStencilAttachment: {
          view: createNativeTextureView(frame.depth),
          depthReadOnly: true
        }
      });
      for (const [bin, route] of frame.publication.transparentRoutes.entries()) {
        if (route.order !== "separate" || route.refractive) {
          continue;
        }
        if (first) {
          separateRoutes++;
        }
        const compose=forward.compose&&route.receiverCompose!==undefined;
        const compiled=compose?frame.publication.receiverComposePipeline(bin):frame.publication.forwardPipeline(bin);
        const descriptor=compose?route.receiverCompose!:route.descriptor;
        const lighting = descriptor.groups[1]!.map((layout) => {
          const entry = lightingEntries.find((candidate) => candidate.binding === layout.binding);
          if (!entry) {
            throw new Error(`Separate translucency missing lighting binding ${layout.binding}`);
          }
          return entry;
        });
        pass.setBindGroup(
          1,
          this.groups.create(device, { layout: compiled.layouts[1]!, entries: lighting })
        );
        const needsFeedback = descriptor.groups[2]!.some((entry) => entry.binding === 1);
        pass.setBindGroup(
          2,
          this.groups.create(device, {
            layout: compiled.layouts[2]!,
            entries: [
              { binding: 0, resource: { buffer: frame.publication.data } },
              { binding: 5, resource: { buffer: frame.publication.transparentDirectory } },
              { binding: 4, resource: { buffer: state.inputs[bin]! } },
              ...(needsFeedback
                ? [{ binding: 1, resource: { buffer: frame.virtualFeedback! } }]
                : [])
            ]
          })
        );
        const phaseMaterialEntries = descriptor.groups[3]!.length > 0 ? route.materialEntries : [];
        pass.setBindGroup(
          3,
          this.groups.create(device, { layout: compiled.layouts[3]!, entries: phaseMaterialEntries })
        );
        const needsRouteUniform = descriptor.groups[0]!.some((entry) => entry.binding === 5);
        const needsBinControl = descriptor.groups[0]!.some((entry) => entry.binding === 6);
        const geometry = frame.geometry;
        for (let partition = 0; partition < 2; partition++) {
          const packetBin = bin * 2 + partition;
          const entries: GPUBindGroupEntry[] = [
            { binding: 0, resource: { buffer: frame.execution.hwClusters } },
            { binding: 2, resource: { buffer: geometry.residentClusters } },
            { binding: 3, resource: { buffer: geometry.instances } },
            { binding: 4, resource: { buffer: state.separateView } },
            ...(needsRouteUniform ? [{ binding: 5, resource: { buffer: state.routes[packetBin]! } }] : []),
            ...(needsBinControl ? [{ binding: 6, resource: { buffer: frame.execution.binControl } }] : []),
            ...geometry.banks.map((buffer, bank) => ({ binding: 7 + bank, resource: { buffer } })),
            { binding: 13, resource: createNativeTextureView(frame.depth) },
            { binding: 14, resource: { buffer: state.separateParameters } },
            { binding: 16, resource: { buffer: temporalViewBuf } },
            { binding: 17, resource: { buffer: sourceInstBuf } }
          ];
          const g0 = this.groups.create(device, { layout: compiled.layouts[0]!, entries });
          pass.setBindGroup(0, g0);
          const indirectOffset =
            (VIEW_GEOMETRY_BIN_HEADER_WORDS +
              packetBin * VIEW_GEOMETRY_BIN_WORDS +
              VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET) *
            4;
          if (partition === 0) {
            // Single-sided bin: draw once with cullMode: "back".
            pass.setPipeline(compiled.pipelines[0]!);
            pass.drawIndirect(frame.execution.binControl, indirectOffset);
            indirectDraws++;
          } else {
            // Double-sided hollow-shell self-sorting in 1 RenderPass:
            // inner backfaces (cullMode: "front") first, then outer frontfaces (cullMode: "back").
            pass.setPipeline(compiled.pipelines[1]!);
            pass.drawIndirect(frame.execution.binControl, indirectOffset);
            pass.setPipeline(compiled.pipelines[0]!);
            pass.drawIndirect(frame.execution.binControl, indirectOffset);
            indirectDraws += 2;
          }
        }
      }
      pass.end();
    });
    recordNativeFact(encoder, "transparency.routes", separateRoutes);
    recordNativeFact(encoder, "transparency.indirectDraws", indirectDraws);
    recordNativeFact(
      encoder,
      "transparency.attachmentBytes",
      frame.clearTarget ? frame.colorTarget.width * frame.colorTarget.height * 8 : 0
    );
  }

  private ensureDummyTemporalViewBuffer(): GPUBuffer {
    if (this.dummyTemporalViewBuffer === null) {
      this.dummyTemporalViewBuffer = this.graphics.device.createBuffer({
        label: "Transparency/dummy temporal view",
        size: NATIVE_TEMPORAL_SEED_VIEW_BYTES,
        usage: GPUBufferUsage.UNIFORM
      });
    }
    return this.dummyTemporalViewBuffer;
  }

  private ensureDummySourceInstancesBuffer(): GPUBuffer {
    if (this.dummySourceInstancesBuffer === null) {
      this.dummySourceInstancesBuffer = this.graphics.device.createBuffer({
        label: "Transparency/dummy source instances",
        size: GPU_INSTANCE_RECORD_STRIDE,
        usage: GPUBufferUsage.STORAGE
      });
    }
    return this.dummySourceInstancesBuffer;
  }

  private ensureSeparateFallbackMrts(
    width: number,
    height: number
  ): { readonly velAccum: GPUTexture; readonly depthMax: GPUTexture } {
    if (
      this.separateFallbackVelAccum !== null &&
      this.separateFallbackDepthMax !== null &&
      this.separateFallbackSize[0] === width &&
      this.separateFallbackSize[1] === height
    ) {
      return { velAccum: this.separateFallbackVelAccum, depthMax: this.separateFallbackDepthMax };
    }
    this.releaseSeparateFallbackMrts(this.lastFence);
    const device = this.graphics.device;
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    this.separateFallbackVelAccum = device.createTexture({
      label: "Transparency/separate fallback vel accum",
      size: [width, height],
      format: "rgba16float",
      usage
    });
    this.separateFallbackDepthMax = device.createTexture({
      label: "Transparency/separate fallback depth max",
      size: [width, height],
      format: "rg16float",
      usage
    });
    this.separateFallbackSize = [width, height];
    this.groups.clear();
    return { velAccum: this.separateFallbackVelAccum, depthMax: this.separateFallbackDepthMax };
  }

  private releaseSeparateFallbackMrts(completion?: Promise<void>): void {
    if (this.separateFallbackVelAccum === null && this.separateFallbackDepthMax === null) {
      return;
    }
    const v = this.separateFallbackVelAccum;
    const d = this.separateFallbackDepthMax;
    this.separateFallbackVelAccum = null;
    this.separateFallbackDepthMax = null;
    this.separateFallbackSize = [0, 0];
    this.groups.clear();
    const dispose = (): void => {
      v?.destroy();
      d?.destroy();
    };
    if (completion) {
      void completion.then(dispose, dispose);
    } else {
      dispose();
    }
  }

  private ensureSeparateHistory(
    width: number,
    height: number
  ): {
    readonly color: readonly [GPUTexture, GPUTexture];
    readonly depth: readonly [GPUTexture, GPUTexture];
  } {
    if (
      this.separateHistory !== null &&
      this.separateDepthHistory !== null &&
      this.separateHistorySize[0] === width &&
      this.separateHistorySize[1] === height
    ) {
      return { color: this.separateHistory, depth: this.separateDepthHistory };
    }
    this.releaseSeparateHistory(this.lastFence);
    const device = this.graphics.device;
    const colorBytes = width * height * 8;
    const depthBytes = width * height * 2;
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING;
    const tex0 = device.createTexture({
      label: "Transparency/separate R5 history 0",
      size: [width, height],
      format: "rgba16float",
      usage
    });
    const tex1 = device.createTexture({
      label: "Transparency/separate R5 history 1",
      size: [width, height],
      format: "rgba16float",
      usage
    });
    const depth0 = device.createTexture({
      label: "Transparency/separate R5 depth history 0",
      size: [width, height],
      format: "r16float",
      usage
    });
    const depth1 = device.createTexture({
      label: "Transparency/separate R5 depth history 1",
      size: [width, height],
      format: "r16float",
      usage
    });
    this.separateHistory = [tex0, tex1];
    this.separateDepthHistory = [depth0, depth1];
    this.separateHistoryHandles = [
      this.graphics.resource_accounting.trackTexture(tex0, colorBytes, "NativeTransparency/R5History", "history"),
      this.graphics.resource_accounting.trackTexture(tex1, colorBytes, "NativeTransparency/R5History", "history"),
      this.graphics.resource_accounting.trackTexture(depth0, depthBytes, "NativeTransparency/R5History", "history"),
      this.graphics.resource_accounting.trackTexture(depth1, depthBytes, "NativeTransparency/R5History", "history")
    ];
    this.separateHistorySize = [width, height];
    this.separateHistoryIndex = 0;
    this.separateHistoryValid = false;
    this.separatePrevViewProj = null;
    this.groups.clear();
    return { color: this.separateHistory, depth: this.separateDepthHistory };
  }

  /** Releases R5 Separate Translucency temporal history immediately to 0 B when unused. */
  releaseSeparateHistory(completion?: Promise<void>): void {
    this.releaseSeparateFallbackMrts(completion);
    if (this.separateHistory === null && this.separateDepthHistory === null) {
      this.separateHistoryValid = false;
      this.separatePrevViewProj = null;
      return;
    }
    const staleColor = this.separateHistory;
    const staleDepth = this.separateDepthHistory;
    const handles = this.separateHistoryHandles;
    this.separateHistory = null;
    this.separateDepthHistory = null;
    this.separateHistoryHandles = [];
    this.separateHistorySize = [0, 0];
    this.separateHistoryIndex = 0;
    this.separateHistoryValid = false;
    this.separatePrevViewProj = null;
    this.groups.clear();
    const dispose = (): void => {
      staleColor?.[0].destroy();
      staleColor?.[1].destroy();
      staleDepth?.[0].destroy();
      staleDepth?.[1].destroy();
      handles.forEach((h) => this.graphics.resource_accounting.destroyed(h));
    };
    if (completion) {
      void completion.then(dispose, dispose);
    } else {
      dispose();
    }
  }

  /**
   * Card I/TSR-b (`R5`, Scope 370): Subpixel jitter-compensated 9-tap deringed Lanczos2 upsample +
   * linear premultiplied `(L, T)` temporal stabilization over immutable Post-TSR `opaqueHdr` into `outputHdr`.
   */
  encodeSeparateComposite(
    command: GPUCommandContext,
    frame: NativeSeparateCompositeFrame
  ): void {
    if (this.stopped || command.closed) {
      return;
    }
    const device = this.graphics.device;
    if (this.compositePipeline === null || this.compositeLayout === null) {
      // Card D3: zero synchronous PSO creation in main loop; pass through opaque HDR while compiling async.
      void this.prepareSeparatePipelines().catch(() => undefined);
      if (
        frame.opaqueHdr.width === frame.outputHdr.width &&
        frame.opaqueHdr.height === frame.outputHdr.height &&
        frame.opaqueHdr.format === frame.outputHdr.format
      ) {
        command.gpu_encoder.copyTextureToTexture(
          { texture: frame.opaqueHdr },
          { texture: frame.outputHdr },
          [frame.outputHdr.width, frame.outputHdr.height, 1]
        );
      }
      return;
    }
    command.onFinished.addOne(() => {
      this.lastFence = command.gpuDone;
    });
    const outW = frame.outputHdr.width;
    const outH = frame.outputHdr.height;
    const inW = frame.separateHdr.width;
    const inH = frame.separateHdr.height;
    const historySet = this.ensureSeparateHistory(outW, outH);
    const readIdx = this.separateHistoryIndex;
    const writeIdx: 0 | 1 = readIdx === 0 ? 1 : 0;

    const t2Passthrough = captureAmortizationOff("t2.taa-passthrough");
    const revertR5 = captureAmortizationOff("revert.m6-r5-motion-reproj");
    let cameraMotionFactor = 0;
    if (frame.resetHistory) {
      this.separateHistoryValid = false;
      cameraMotionFactor = 1;
    } else if (revertR5 && frame.unjitteredViewProj !== undefined) {
      // Legacy fallback ONLY when `revert.m6-r5-motion-reproj` is armed for liveness proof.
      if (this.separatePrevViewProj !== null) {
        let maxDiff = 0;
        for (let i = 0; i < 16; i++) {
          const d = Math.abs(frame.unjitteredViewProj[i]! - this.separatePrevViewProj[i]!);
          if (d > maxDiff) {
            maxDiff = d;
          }
        }
        cameraMotionFactor = Math.min(1, Math.max(0, (maxDiff - 1e-4) / 8e-4));
      } else {
        this.separatePrevViewProj = new Float32Array(16);
      }
      this.separatePrevViewProj.set(frame.unjitteredViewProj);
    }
    // M6 §2.6: Production R5 NEVER disables temporal accumulation on camera/object motion (`alphaBlend` stays 0.16);
    // true 3D MV reprojection + depth occlusion + multi-layer velocity-variance conflict handles motion cleanly.
    const alphaBlend = t2Passthrough
      ? 1.0
      : !this.separateHistoryValid
        ? 1.0
        : revertR5
          ? 0.25 + 0.75 * cameraMotionFactor
          : 0.16;
    const motionReprojActive = !revertR5 && !t2Passthrough && this.separateHistoryValid;
    this.lastSeparateTelemetry = {
      alphaBlend,
      cameraMotionFactor,
      historyValid: this.separateHistoryValid && !t2Passthrough,
      motionReprojActive,
      t2Passthrough
    };

    const layout = this.compositeLayout;
    const pipeline = this.compositePipeline;
    if (this.compositeParamsBuffer === null) {
      this.compositeParamsBuffer = device.createBuffer({
        label: "Transparency/separate composite params",
        size: 64,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
    }
    const jDelta = frame.jitterDeltaUv ?? [0, 0];
    this.compositeParamsU32[0] = outW >>> 0;
    this.compositeParamsU32[1] = outH >>> 0;
    this.compositeParamsU32[2] = inW >>> 0;
    this.compositeParamsU32[3] = inH >>> 0;
    this.compositeParamsF32[4] = frame.jitterPx[0];
    this.compositeParamsF32[5] = frame.jitterPx[1];
    this.compositeParamsF32[6] = inW / Math.max(1, outW);
    this.compositeParamsF32[7] = inH / Math.max(1, outH);
    this.compositeParamsF32[8] = alphaBlend;
    this.compositeParamsU32[9] = this.separateHistoryValid && !t2Passthrough ? 1 : 0;
    this.compositeParamsU32[10] = (t2Passthrough ? 1 : 0) | (revertR5 ? 2 : 0);
    this.compositeParamsU32[11] = 0;
    this.compositeParamsF32[12] = jDelta[0];
    this.compositeParamsF32[13] = jDelta[1];
    this.compositeParamsF32[14] = 0;
    this.compositeParamsF32[15] = 0;
    command.writeBuffer(this.compositeParamsBuffer, 0, this.compositeParamsScratch, 0, 64);

    let velAccumTex = frame.separateVelAccum;
    let depthMaxTex = frame.separateDepthMax;
    if (velAccumTex === undefined || depthMaxTex === undefined) {
      const fb = this.ensureSeparateFallbackMrts(inW, inH);
      velAccumTex ??= fb.velAccum;
      depthMaxTex ??= fb.depthMax;
    }

    const pass = beginNativeComputePass(command, 370, {
      label: "Transparency/separate composite"
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      this.groups.create(device, {
        layout,
        entries: [
          { binding: 0, resource: createNativeTextureView(frame.opaqueHdr) },
          { binding: 1, resource: createNativeTextureView(frame.separateHdr) },
          { binding: 2, resource: createNativeTextureView(historySet.color[readIdx]) },
          { binding: 3, resource: { buffer: this.compositeParamsBuffer } },
          { binding: 4, resource: { buffer: frame.preExposure } },
          { binding: 5, resource: { buffer: frame.priorExposure } },
          { binding: 6, resource: createNativeTextureView(frame.outputHdr) },
          { binding: 7, resource: createNativeTextureView(historySet.color[writeIdx]) },
          { binding: 8, resource: createNativeTextureView(velAccumTex) },
          { binding: 9, resource: createNativeTextureView(depthMaxTex) },
          { binding: 10, resource: createNativeTextureView(historySet.depth[readIdx]) },
          { binding: 11, resource: createNativeTextureView(historySet.depth[writeIdx]) },
          { binding: 12, resource: this.airSampler }
        ]
      })
    );
    pass.dispatchWorkgroups(Math.ceil(outW / 8), Math.ceil(outH / 8));
    pass.end();
    this.separateHistoryIndex = writeIdx;
    this.separateHistoryValid = true;
  }

  /**
   * Capture-only RGB transmission delta writer for Separate Translucency (`0 B` and 0 passes when unarmed).
   * Writes `delta = (sep.rgb + (sep.a - 1) * opaque.rgb) / preExposure` (Rec.2020 -> Rec.709) into
   * the shared `term_transmission` buffer on covered Separate Translucency pixels.
   */
  encodeSeparateTranslucencyTermsCapture(
    command: GPUCommandContext,
    frame: {
      readonly opaqueHdr: GPUTexture;
      readonly separateHdr: GPUTexture;
      readonly preExposure: GPUBuffer;
      readonly transmissionTermsBuffer: GPUBuffer;
      readonly width: number;
      readonly height: number;
    }
  ): void {
    if (this.stopped || command.closed || !lightingTermsCaptureArmed()) {
      return;
    }
    const device = this.graphics.device;
    if (this.separateTermsPipeline === null || this.separateTermsLayout === null) {
      if (this.separateTermsReady === null) {
        const layout = device.createBindGroupLayout({
          label: "Transparency/separate terms capture layout",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
          ]
        });
        this.separateTermsLayout = layout;
        const mod = device.createShaderModule({
          label: "Transparency/separate terms capture wgsl",
          code: /* wgsl */ `
${LINEAR_REC2020_TO_REC709_WGSL}
@group(0) @binding(0) var opaque_hdr: texture_2d<f32>;
@group(0) @binding(1) var separate_hdr: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> pre_exp_buf: array<f32>;
@group(0) @binding(3) var<storage, read_write> trans_terms: array<vec2u>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let sep_dims = textureDimensions(separate_hdr);
  if (any(id.xy >= sep_dims)) {
    return;
  }
  let px = vec2i(id.xy);
  let sep = textureLoad(separate_hdr, px, 0);
  if (sep.a >= 0.999 && sep.r + sep.g + sep.b <= 1.0e-6) {
    return;
  }
  let op_dims = textureDimensions(opaque_hdr);
  let op_px = clamp(
    vec2i((vec2f(id.xy) + vec2f(0.5)) / vec2f(sep_dims) * vec2f(op_dims)),
    vec2i(0),
    max(vec2i(op_dims) - vec2i(1), vec2i(0))
  );
  let opaque = textureLoad(opaque_hdr, op_px, 0);
  let pre_exp = max(pre_exp_buf[0], 1.0e-20);
  let delta_2020 = sep.rgb + (sep.a - 1.0) * opaque.rgb;
  let delta_709 = clamp(
    eengine_linear_rec2020_to_rec709(delta_2020) / pre_exp,
    vec3f(-65504.0),
    vec3f(65504.0)
  );
  let idx = id.y * sep_dims.x + id.x;
  if (idx < arrayLength(&trans_terms)) {
    trans_terms[idx] = vec2u(pack2x16float(delta_709.rg), pack2x16float(vec2f(delta_709.b, 1.0)));
  }
}
`
        });
        this.separateTermsReady = PipelineCompilationQueue.forDevice(device)
          .run(
            () =>
              device.createComputePipelineAsync({
                label: "Transparency/separate terms capture",
                layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
                compute: { module: mod, entryPoint: "main" }
              }),
            "Transparency/separate terms capture",
            PipelineCompilationPriority.Material
          )
          .then((pipeline) => {
            this.separateTermsPipeline = pipeline;
          })
          .catch(() => {
            this.separateTermsReady = null;
          });
      }
      return;
    }
    const pass = command.gpu_encoder.beginComputePass({ label: "Transparency/separate terms capture" });
    pass.setPipeline(this.separateTermsPipeline);
    pass.setBindGroup(
      0,
      this.groups.create(device, {
        layout: this.separateTermsLayout,
        entries: [
          { binding: 0, resource: createNativeTextureView(frame.opaqueHdr) },
          { binding: 1, resource: createNativeTextureView(frame.separateHdr) },
          { binding: 2, resource: { buffer: frame.preExposure } },
          { binding: 3, resource: { buffer: frame.transmissionTermsBuffer } }
        ]
      })
    );
    pass.dispatchWorkgroups(Math.ceil(frame.width / 8), Math.ceil(frame.height / 8));
    pass.end();
  }

  /**
   * Card I/M6 Refractive Front G-Buffer (`Transparency/RefractiveFrontGbuf`, Scope 387):
   * rasterizes front-facing refractive solid meshes (`route.refractive === true`, `transmission_factor > 0`)
   * into transient `rgba32uint` (`N_sh`, `N_geom`, `sqrt(baseColor/roughness)`, `matSlot | (instOrd << 16)`)
   * + Reverse-Z `depth32float`, strictly rejecting fragments behind opaque `opaqueDepth`.
   */
  encodeRefractiveFrontGbuf(
    command: GPUCommandContext,
    frame: NativeRefractiveFrontGbufFrame
  ): boolean {
    if (this.stopped || command.closed || !frame.publication.hasRefractiveTransmission) {
      return false;
    }
    const device = this.graphics.device;
    if (
      frame.glassGbuf.format !== "rgba32uint" ||
      frame.glassDepth.format !== "depth32float" ||
      frame.opaqueDepth.format !== "depth32float" ||
      frame.glassGbuf.width !== frame.opaqueDepth.width ||
      frame.glassGbuf.height !== frame.opaqueDepth.height ||
      frame.glassDepth.width !== frame.opaqueDepth.width ||
      frame.glassDepth.height !== frame.opaqueDepth.height
    ) {
      throw new RangeError(
        "Refractive front G-Buffer requires matched rgba32uint target, glass depth32float, and opaque depth32float"
      );
    }
    const closure=frame.glassOpticalClosure;
    if(closure&&(closure.format!=="rgba32uint"||closure.width!==frame.glassGbuf.width||closure.height!==frame.glassGbuf.height||
      frame.publication.transparentRoutes.some(r=>r.refractive&&!r.refractiveClosure)))
      throw new RangeError("Refractive optical closure MRT requires complete current route and matching extent");
    if (
      frame.publication.transparentRoutes.some(
        (route) => route.refractive && route.program.virtualTextures
      ) &&
      !frame.virtualFeedback
    ) {
      throw new Error("Refractive front G-Buffer requires the shared frame VT feedback writer");
    }
    const state = this.ensureAllocation(frame.geometry, frame.publication);
    const encoder = command.gpu_encoder;
    command.onFinished.addOne(() => {
      this.lastFence = command.gpuDone;
    });
    command.writeBuffer(
      state.separateParameters,
      0,
      new Float32Array([1, frame.worldToUnit, frame.frameIndex, frame.lightingDiagnostic]).buffer,
      0,
      16
    );
    encoder.copyBufferToBuffer(frame.preExposure, 0, state.separateParameters, 0, 4);
    encoder.copyBufferToBuffer(frame.camera, 384, state.separateView, 0, 64);
    encoder.copyBufferToBuffer(frame.camera, 128, state.separateView, 64, 64);
    encoder.copyBufferToBuffer(frame.camera, 240, state.separateView, 128, 12);

    let indirectDraws = 0;
    frame.execution.encodePackets(command, (first) => {
      const pass = beginNativeRenderPass(command, 387, {
        label: "Transparency/RefractiveFrontGbuf",
        colorAttachments: [
          {
            view: createNativeTextureView(frame.glassGbuf),
            loadOp: first ? "clear" : "load",
            storeOp: "store",
            clearValue: [0, 0, 0, 0]
          },
          ...(closure?[{view:createNativeTextureView(closure),loadOp:first?"clear" as const:"load" as const,storeOp:"store" as const,clearValue:[0,0,0,0]}]:[])
        ],
        depthStencilAttachment: {
          view: createNativeTextureView(frame.glassDepth),
          depthLoadOp: first ? "clear" : "load",
          depthStoreOp: "store",
          depthClearValue: 0
        }
      });
      for (const [bin, route] of frame.publication.transparentRoutes.entries()) {
        if (!route.refractive) {
          continue;
        }
        const compiled = closure?frame.publication.refractiveClosurePipeline(bin):frame.publication.forwardPipeline(bin);
        const descriptor = closure?route.refractiveClosure!:route.descriptor;
        pass.setBindGroup(
          1,
          this.groups.create(device, { layout: compiled.layouts[1]!, entries: [] })
        );
        const needsFeedback = descriptor.groups[2]!.some((entry) => entry.binding === 1);
        pass.setBindGroup(
          2,
          this.groups.create(device, {
            layout: compiled.layouts[2]!,
            entries: [
              { binding: 0, resource: { buffer: frame.publication.data } },
              { binding: 5, resource: { buffer: frame.publication.transparentDirectory } },
              { binding: 4, resource: { buffer: state.inputs[bin]! } },
              ...(needsFeedback
                ? [{ binding: 1, resource: { buffer: frame.virtualFeedback! } }]
                : [])
            ]
          })
        );
        const phaseMaterialEntries = descriptor.groups[3]!.length > 0 ? route.materialEntries : [];
        pass.setBindGroup(
          3,
          this.groups.create(device, { layout: compiled.layouts[3]!, entries: phaseMaterialEntries })
        );
        const needsRouteUniform = descriptor.groups[0]!.some((entry) => entry.binding === 5);
        const needsBinControl = descriptor.groups[0]!.some((entry) => entry.binding === 6);
        const geometry = frame.geometry;
        for (let partition = 0; partition < 2; partition++) {
          const packetBin = bin * 2 + partition;
          const entries: GPUBindGroupEntry[] = [
            { binding: 0, resource: { buffer: frame.execution.hwClusters } },
            { binding: 2, resource: { buffer: geometry.residentClusters } },
            { binding: 3, resource: { buffer: geometry.instances } },
            { binding: 4, resource: { buffer: state.separateView } },
            ...(needsRouteUniform ? [{ binding: 5, resource: { buffer: state.routes[packetBin]! } }] : []),
            ...(needsBinControl ? [{ binding: 6, resource: { buffer: frame.execution.binControl } }] : []),
            ...geometry.banks.map((buffer, bank) => ({ binding: 7 + bank, resource: { buffer } })),
            { binding: 13, resource: createNativeTextureView(frame.opaqueDepth) },
            { binding: 14, resource: { buffer: state.separateParameters } }
          ];
          pass.setBindGroup(0, this.groups.create(device, { layout: compiled.layouts[0]!, entries }));
          pass.setPipeline(compiled.pipelines[partition & 1]!);
          const indirectOffset =
            (VIEW_GEOMETRY_BIN_HEADER_WORDS +
              packetBin * VIEW_GEOMETRY_BIN_WORDS +
              VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET) *
            4;
          pass.drawIndirect(frame.execution.binControl, indirectOffset);
          indirectDraws++;
        }
      }
      pass.end();
    });
    recordNativeFact(encoder, "transparency.refractiveIndirectDraws", indirectDraws);
    return indirectDraws > 0;
  }

  private allocate(
    geometry: NativeSurfaceGeometry,
    publication: GpuNativeMaterialPublication
  ): Allocation {
    const device = this.graphics.device;
    const handles: ResourceHandle[] = [];
    const buffers: GPUBuffer[] = [];
    const make = (values: ArrayBufferView<ArrayBuffer>): GPUBuffer => {
      const buffer = device.createBuffer({
        label: "Transparency/view and route",
        size: values.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        mappedAtCreation: true
      });
      new Uint8Array(buffer.getMappedRange()).set(
        new Uint8Array(values.buffer, values.byteOffset, values.byteLength)
      );
      buffer.unmap();
      buffers.push(buffer);
      handles.push(
        this.graphics.resource_accounting.created(
          {
            kind: "buffer",
            category: "transient",
            owner: "NativeTransparency",
            bytes: buffer.size,
            label: buffer.label
          },
          buffer
        )
      );
      return buffer;
    };
    const makeStorage = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      const buffer = device.createBuffer({ label, size, usage });
      buffers.push(buffer);
      handles.push(
        this.graphics.resource_accounting.created(
          {
            kind: "buffer",
            category: "transient",
            owner: "NativeTransparency",
            bytes: buffer.size,
            label: buffer.label
          },
          buffer
        )
      );
      return buffer;
    };
    try {
      const view = new Uint32Array(40);
      return {
        geometry,
        publication,
        view: make(view),
        parameters: make(new Float32Array(4)),
        shadingView: make(new Uint32Array(4)),
        separateView: make(new Uint32Array(40)),
        separateParameters: make(new Float32Array(4)),
        separateShadingView: make(new Uint32Array(4)),
        clearParams: make(new Uint32Array(4)),
        clearState: makeStorage(
          "Transparency/clear state",
          16,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
        ),
        clearIndirect: makeStorage(
          "Transparency/clear indirect args",
          16,
          GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT
        ),
        routes: publication.transparentRoutes.flatMap((_route, bin) =>
          [0, 1].map((side) => make(new Uint32Array([bin, bin * 2 + side, 0, 0])))
        ),
        inputs: publication.transparentRoutes.map((route) =>
          make(new Float32Array(Math.max(1, route.program.inputCount) * 4))
        ),
        handles
      };
    } catch (error) {
      buffers.forEach((buffer) => buffer.destroy());
      handles.forEach((handle) => this.graphics.resource_accounting.destroyed(handle));
      throw error;
    }
  }

  private release(state: Allocation): void {
    if (this.retired.has(state) || this.state === state) {
      // Geometry resources retire with their View owner.
    } else {
      return;
    }
    [
      state.view,
      state.parameters,
      state.shadingView,
      state.separateView,
      state.separateParameters,
      state.separateShadingView,
      state.clearParams,
      state.clearState,
      state.clearIndirect,
      ...state.routes,
      ...state.inputs
    ].forEach((buffer) => buffer.destroy());
    state.handles.forEach((handle) => this.graphics.resource_accounting.destroyed(handle));
    this.retired.delete(state);
  }

  releaseFrameResources(completion: Promise<void>): void {
    this.forwardIncident?.retire();this.forwardIncident=null;
    this.releaseSeparateHistory(completion);
    const state = this.state;
    if (!state) {
      return;
    }
    this.state = null;
    this.groups.clear();
    this.retired.add(state);
    void completion.then(() => this.release(state));
  }

  destroy(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.forwardIncident?.retire();this.forwardIncident=null;
    this.groups.clear();
    if (this.state) {
      this.release(this.state);
      this.state = null;
    }
    for (const state of this.retired) {
      this.release(state);
    }
    this.neutralSharedShadowTex?.destroy();
    this.neutralSharedShadowTex = null;
    this.neutralSharedShadowParams?.destroy();
    this.neutralSharedShadowParams = null;
    this.neutralSharedShadowEntries = null;
    this.releaseSeparateHistory();
    this.dummyTemporalViewBuffer?.destroy();
    this.dummyTemporalViewBuffer = null;
    this.dummySourceInstancesBuffer?.destroy();
    this.dummySourceInstancesBuffer = null;
    this.compositeParamsBuffer?.destroy();
    this.compositeParamsBuffer = null;
    this.compositePipeline = null;
    this.compositeLayout = null;
    this.compositeReady = null;
    this.separateSortBinsBuffer?.destroy();
    this.separateSortBinsBuffer = null;
    this.separateSortPipeline = null;
    this.separateSortLayout = null;
    this.separateTermsPipeline = null;
    this.separateTermsLayout = null;
    this.separateTermsReady = null;
  }
}

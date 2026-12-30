import type { ViewGeometryExecution } from "../ViewGeometryExecution.js";
import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { VSM_COMPACT_DEMAND_WORDS_WGSL } from "../../shaders/vsm/vsm_admission.js";
import { VSM_RESIDENCY_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import {
  VSM_DIMENSIONS_WORD,
  VSM_CONTROL_WORD,
  VSM_PARAMETERS_WORD,
  VSM_FOOTPRINT_WORD,
  VSM_CASTER_BOUNDS_BYTE_OFFSET,
  VSM_CASTER_DEPTH_BYTE_OFFSET
} from "../../gpu/GpuVsmProjectionAbi.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import {
  packVsmProjection,
  VSM_PROJECTION_CONSTANT_BYTES,
  VSM_DEPTH_RANGE_BYTE_OFFSET,
  VSM_DEPTH_RANGE_BYTES,
  VSM_IDENTITY_BYTE_OFFSET,
  type VsmDirectionalFrameConstants
} from "./VsmProjection.js";
export { buildVsmDirectionalFrameConstants, type VsmDirectionalFrameConstants } from "./VsmProjection.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import { VsmResources } from "./VsmResources.js";
import {
  VSM_RECEIVER_DEMAND_WGSL,
  VSM_RESET_DEMAND_WGSL,
  vsmReceiverDemandDiagnosticWgsl
} from "../../shaders/vsm/vsm_receiver_demand.js";
import { VSM_DEFAULT_SETTINGS, VSM_DEBUG_VIEWS, effectiveVsmFilterMode } from "./VsmSettings.js";
import { VSM_FILTER_MODES, packVsmTemporalControl } from "../../gpu/GpuVsmFilterAbi.js";

export interface VsmReceiverDemandInputs {
  readonly viewIdentity?: object;
  readonly viewState?: readonly number[];
  readonly viewPhase?: readonly number[];
  readonly media?: {
    readonly parameters: ResourceId;
    readonly volumes: ResourceId;
  };
  readonly transparentCapacity?: number;
  readonly transparentExecution?: ViewGeometryExecution;
  readonly transparentGeometry?: NativeSurfaceGeometry;
  readonly transparentResources?: readonly ResourceId[];
  readonly width: number;
  readonly height: number;
  readonly camera: ResourceId;
  /** Source 336 B instances (used only by optional transparent receiver bounds). */
  readonly instances: ResourceId;
  /** 64 B HotFrameInstance buffer read by opaque receiver demand (Scheme 2B ready). */
  readonly frameInstances: ResourceId;
  readonly depthRange: ResourceId;
  readonly frame: VsmDirectionalFrameConstants;
  readonly depth: ResourceId;
  /** Per-pixel r32uint instance_id_tex (replaces visibilityKey dependency). */
  readonly instanceId: ResourceId;
  readonly resources: VsmResources;
  readonly generation: number;
  readonly filterNoiseWordOffset?: number;
  readonly filterPhase?: number;
  readonly temporal?: boolean;
  readonly accumulate?: boolean;
  /** Optional additional fixed support. PCSS also publishes depth-dependent page support. */
  readonly boundedFilterFootprintRadiusTexels?: number;
}

export interface VsmDemandFrame {
  readonly demand: ResourceId;
  readonly priority: ResourceId;
  readonly samplingConstants: ResourceId;
  readonly generation: number;
  readonly capacity: number;
}

const CONSTANT_BYTES = VSM_PROJECTION_CONSTANT_BYTES;
export function vsmReceiverDispatch(width: number, height: number): readonly [number, number] {
  if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1) {
    throw new RangeError("VSM receiver demand extent is invalid");
  }
  return [Math.ceil(width / 8), Math.ceil(height / 8)];
}

function packConstants(
  input: VsmReceiverDemandInputs,
  resources: VsmResources,
  strideControlWord = 0
): ArrayBuffer {
  if (
    input.frame.lightView.length !== 16 ||
    input.frame.clipOriginExtent.length < resources.capabilities.clipLevels
  ) {
    throw new RangeError("VSM receiver demand requires a light view and every clip level");
  }
  const data = packVsmProjection(input.frame);
  const floats = new Float32Array(data);
  const uints = new Uint32Array(data);
  uints.set(
    [input.width, input.height, resources.capabilities.pageSize, resources.capabilities.virtualPagesPerAxis],
    VSM_DIMENSIONS_WORD
  );
  uints.set(
    [
      resources.capabilities.clipLevels,
      input.generation >>> 0,
      resources.capabilities.demandCapacity,
      strideControlWord >>> 0
    ],
    VSM_CONTROL_WORD
  );
  floats.set([1 / input.width, 1 / input.height, 1, 0], VSM_PARAMETERS_WORD);
  const settings = input.frame.settings ?? VSM_DEFAULT_SETTINGS;
  const mode = effectiveVsmFilterMode(settings);
  const activeRadius =
    mode === "point"
      ? 0
      : mode === "stable-pcf"
        ? 3
        : 0;
  const radius = input.boundedFilterFootprintRadiusTexels ?? activeRadius;
  if (!Number.isFinite(radius) || radius < activeRadius || radius > resources.capabilities.pageSize) {
    throw new RangeError("VSM footprint must include all active taps and be at most one page in radius");
  }
  floats.set(
    [radius, activeRadius, settings.clipTransitionRatio, resources.capabilities.border],
    VSM_FOOTPRINT_WORD
  );
  floats[VSM_PARAMETERS_WORD + 2] = settings.lightSize;
  const smrtPrimary=Boolean(mode!=="point"&&settings.debugView==="none")&&!captureAmortizationOff("revert.sun-smrt-primary");
  // Stable projection can differ from current physical sun by its actual
  // hysteresis angle. Demand covers the whole projected disc plus drift.
  floats[VSM_PARAMETERS_WORD + 3] = smrtPrimary ? 2 : mode === "soft-pcss" ? 1 : 0;
  if(smrtPrimary)floats[VSM_FOOTPRINT_WORD+1]=Math.tan(Math.atan(Math.max(.0005,settings.lightSize*.00465))+settings.sunDirectionHysteresisRad);
  return data;
}

/** Same projection ABI as raster. Biases stay in shadow texels until the
 * sampler scales by the actual level/mip world texel and stable inverse Z range. */
export function packVsmSamplingConstants(input: VsmReceiverDemandInputs): ArrayBuffer {
  const data = packConstants(input, input.resources);
  const floats = new Float32Array(data);
  const uints = new Uint32Array(data);
  const profile = input.resources.capabilities;
  const mode=effectiveVsmFilterMode(input.frame.settings??VSM_DEFAULT_SETTINGS);
  floats[VSM_FOOTPRINT_WORD+1]=mode==="stable-pcf"?3:0;
  uints.set(
    [profile.virtualPagesPerAxis, profile.pageSize, profile.border, profile.atlasPagesPerAxis],
    VSM_DIMENSIONS_WORD
  );
  const settings = input.frame.settings ?? VSM_DEFAULT_SETTINGS;
  const filterMode = effectiveVsmFilterMode(settings);
  const phase = input.filterPhase ?? 0;
  const noiseOffset = input.filterNoiseWordOffset ?? 0;
  const temporal = input.temporal ?? true;
  uints.set(
    [profile.clipLevels, input.generation, VSM_FILTER_MODES[filterMode], packVsmTemporalControl(phase, temporal)],
    VSM_CONTROL_WORD
  );
  floats.set(
    [
      settings.angularBiasTexels,
      settings.depthBiasTexels,
      settings.clipTransitionRatio,
      settings.lightSize ?? settings.filterRadiusTexels
    ],
    VSM_PARAMETERS_WORD
  );
  uints[VSM_IDENTITY_BYTE_OFFSET / 4 + 2] = VSM_DEBUG_VIEWS[settings.debugView];
  uints[VSM_IDENTITY_BYTE_OFFSET / 4 + 3] = noiseOffset;
  return data;
}

export interface VsmReceiverDemandPreparation {
  /** Transparent receiver windows are compiled only for scenes with an
   * admitted transparency route. */
  readonly transparent?: boolean;
  /** Media receivers are consumed only when volumetrics publish a fog grid. */
  readonly media?: boolean;
}

/** GPU receiver demand producer. It never reads demand back or chooses work on CPU. */
export class VsmReceiverDemandPass {
  async preparePipelines(options: VsmReceiverDemandPreparation = {}): Promise<void> {
    const jobs = [
      this.pipeline.prepare(),
      this.coarsePipeline.prepare(),
      this.supportPreparePipeline.prepare(),
      this.supportPipeline.prepare(),
      this.resetPipeline.prepare(),
      this.resetScores.prepare(),
      this.mergeScores.prepare(),
      this.compactPipeline.prepare()
    ];
    if (options.transparent ?? true) {
      jobs.push(this.transparentPrepare.prepare(), this.transparentPipeline.prepare());
    }
    if (options.media ?? true) {
      jobs.push(this.mediaPipeline.prepare());
    }
    await Promise.all(jobs);
  }

  private readonly mediaPipeline: PreparedComputePipeline;
  private readonly constants: GPUBuffer;
  private readonly layout: GPUBindGroupLayout;
  private readonly pipeline: PreparedComputePipeline;
  private readonly transparentPrepare: PreparedComputePipeline;
  private readonly transparentLayout: GPUBindGroupLayout;
  private readonly transparentPipeline: PreparedComputePipeline;
  private readonly coarsePipeline: PreparedComputePipeline;
  private readonly supportPreparePipeline: PreparedComputePipeline;
  private readonly supportPipeline: PreparedComputePipeline;
  private readonly supportIndirect: GPUBuffer;
  private readonly resetPipeline: PreparedComputePipeline;
  private readonly resetScores: PreparedComputePipeline;
  private readonly mergeScores: PreparedComputePipeline;
  private readonly compactPipeline: PreparedComputePipeline;
  private readonly compactConstants: GPUBuffer;
  private readonly compactWords = new Uint32Array(VSM_RESIDENCY_CONSTANT_BYTES / 4);
  private readonly bindGroups = new GpuBindGroupCache(8);
  private diagnosticWorkgroups: GPUBuffer | null = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly demandDiagnostics = false,
    private readonly accounting?: ResourceAccounting
  ) {
    if (device.limits.maxStorageBuffersPerShaderStage < 6 + Number(demandDiagnostics)) {
      throw new RangeError("VSM receiver demand exceeds negotiated storage bindings");
    }
    this.constants = device.createBuffer({
      label: "VSM/receiver demand constants",
      size: CONSTANT_BYTES,
      usage:
        GPUBufferUsage.UNIFORM |
        GPUBufferUsage.COPY_DST |
        (this.demandDiagnostics ? GPUBufferUsage.COPY_SRC : 0)
    });
    this.accounting?.trackBuffer(this.constants, "VsmReceiverDemandPass", "resident");
    this.layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 11, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 13, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 14, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        ...(this.demandDiagnostics
          ? [{ binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" as const } }]
          : [])
      ]
    });
    const demandModule = device.createShaderModule({
      code: this.demandDiagnostics ? vsmReceiverDemandDiagnosticWgsl() : VSM_RECEIVER_DEMAND_WGSL
    });
    this.pipeline = new PreparedComputePipeline(device, {
      label: "VSM/receiver demand",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      compute: {
        module: demandModule,
        entryPoint: "main"
      }
    });
    this.mediaPipeline = new PreparedComputePipeline(device, {
      layout: "auto",
      compute: {
        module: demandModule,
        entryPoint: "media_receivers"
      }
    });
    this.transparentPrepare = new PreparedComputePipeline(device, {
      label: "VSM/transparent actual count",
      layout: "auto",
      compute: {
        module: demandModule,
        entryPoint: "transparent_prepare"
      }
    });
    this.transparentLayout = device.createBindGroupLayout({
      entries: [
        ...[0, 3].map(
          (binding): GPUBindGroupLayoutEntry => ({
            binding,
            visibility: 4,
            buffer: { type: "uniform" }
          })
        ),
        ...[4, 8, 9, 11].map(
          (binding): GPUBindGroupLayoutEntry => ({
            binding,
            visibility: 4,
            buffer: { type: "storage" }
          })
        ),
        ...[5, 6, 10, 13].map(
          (binding): GPUBindGroupLayoutEntry => ({
            binding,
            visibility: 4,
            buffer: { type: "read-only-storage" }
          })
        )
      ]
    });
    this.transparentPipeline = new PreparedComputePipeline(device, {
      label: "VSM/transparent receiver bounds",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.transparentLayout] }),
      compute: {
        module: demandModule,
        entryPoint: "transparent_bounds"
      }
    });
    this.compactConstants = device.createBuffer({
      label: "VSM/demand word dimensions",
      size: VSM_RESIDENCY_CONSTANT_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.compactConstants, "VsmReceiverDemandPass", "resident");
    this.supportIndirect = device.createBuffer({
      label: "VSM/PCSS support indirect dispatch",
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.supportIndirect, "VsmReceiverDemandPass", "work-cache");
    this.compactPipeline = new PreparedComputePipeline(device, {
      label: "VSM/compact active demand words",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: VSM_COMPACT_DEMAND_WORDS_WGSL }),
        entryPoint: "compact_words"
      }
    });
    const resetModule = device.createShaderModule({ code: VSM_RESET_DEMAND_WGSL });
    this.resetPipeline = new PreparedComputePipeline(device, {
      label: "VSM/reset active demand",
      layout: "auto",
      compute: { module: resetModule, entryPoint: "main" }
    });
    this.resetScores = new PreparedComputePipeline(device, {
      label: "VSM/reset current receiver scores",
      layout: "auto",
      compute: { module: resetModule, entryPoint: "reset_scores" }
    });
    this.mergeScores = new PreparedComputePipeline(device, {
      label: "VSM/merge complete receiver support",
      layout: "auto",
      compute: { module: resetModule, entryPoint: "merge_scores" }
    });
    this.coarsePipeline = new PreparedComputePipeline(device, {
      label: "VSM/complete coarse coverage",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      compute: {
        module: demandModule,
        entryPoint: "mark_coarse"
      }
    });
    this.supportPreparePipeline = new PreparedComputePipeline(device, {
      label: "VSM/prepare PCSS support dispatch",
      layout: "auto",
      compute: { module: demandModule, entryPoint: "prepare_support" }
    });
    this.supportPipeline = new PreparedComputePipeline(device, {
      label: "VSM/complete PCSS page support",
      layout: "auto",
      compute: { module: demandModule, entryPoint: "expand_support" }
    });
  }

  addToGraph(graph: FrameGraph, input: VsmReceiverDemandInputs): VsmDemandFrame {
    const profile = input.resources.capabilities;
    if (input.resources.profile === "shadow-disabled") {
      throw new Error("VSM receiver demand requires an enabled profile");
    }
    if (
      !Number.isInteger(input.width) ||
      input.width < 1 ||
      !Number.isInteger(input.height) ||
      input.height < 1 ||
      input.width > Number(this.device.limits.maxTextureDimension2D) ||
      input.height > Number(this.device.limits.maxTextureDimension2D) ||
      input.width * input.height * 3 > 0xffffffff
    ) {
      throw new RangeError("VSM receiver demand extent exceeds device limits");
    }
    if (!Number.isSafeInteger(input.generation) || input.generation < 0) {
      throw new RangeError("VSM generation is invalid");
    }
    const demandBuffer = input.resources.requestedPages;
    if (!demandBuffer) {
      throw new Error("VSM demand buffer is unavailable");
    }
    let diagnostic: ResourceId | undefined;
    if (this.demandDiagnostics) {
      const [groupsX, groupsY] = vsmReceiverDispatch(input.width, input.height);
      const size = 16 + groupsX * groupsY * 16;
      if (size > this.device.limits.maxStorageBufferBindingSize || size > this.device.limits.maxBufferSize) {
        throw new RangeError("VSM demand diagnostic capacity exceeds device limits");
      }
      if (this.diagnosticWorkgroups?.size !== size) {
        this.accounting?.destroyedPhysical(this.diagnosticWorkgroups);
        this.diagnosticWorkgroups?.destroy();
        this.diagnosticWorkgroups = this.device.createBuffer({
          label: "Diagnostic/VSM receiver workgroups",
          size,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
        });
        this.accounting?.trackBuffer(this.diagnosticWorkgroups, "VsmReceiverDemandPass", "profiler");
      }
      diagnostic = graph.import_resource(
        "Diagnostic/VSM receiver workgroups",
        { kind: "imported" },
        this.diagnosticWorkgroups
      );
    }
    const constants = graph.import_resource(
      "VSM/receiver demand constants",
      { kind: "imported", label: "VSM receiver demand constants" },
      this.constants
    );
    const demand = graph.import_resource(
      "VSM/demand",
      { kind: "imported", label: "VSM demand buffer" },
      demandBuffer
    );
    const admitted = graph.import_resource(
      "VSM/previous admitted words",
      { kind: "imported" },
      input.resources.getBuffer("admittedPages")!
    );
    const activeWords = graph.import_resource(
      "VSM/active demand words",
      { kind: "imported" },
      input.resources.getBuffer("demandWords")!
    );
    const priority = graph.import_resource(
      "VSM/receiver screen benefit",
      { kind: "imported" },
      input.resources.getBuffer("receiverPriority")!
    );
    const receiverSeeds = graph.import_resource("VSM/receiver seed pages", { kind: "imported" },
      input.resources.getBuffer("receiverSeeds")!);
    const minimumDepth = graph.import_resource("VSM/receiver minimum depth", { kind: "imported" },
      input.resources.getBuffer("receiverMinimumDepth")!);
    const peakPriority = graph.import_resource(
      "VSM/receiver phase peak priority",
      { kind: "imported" },
      input.resources.getBuffer("receiverPeakPriority")!
    );
    if (!input.resources.pageConstants) {
      throw new Error("VSM sampling constants are unavailable");
    }
    const sampling = graph.import_resource(
      "VSM/sampling constants",
      { kind: "imported" },
      input.resources.pageConstants
    );
    const spatialCoverage = graph.import_resource("VSM/receiver spatial coverage", { kind: "imported" }, input.resources.getBuffer("spatialCoverage")!);
    const useStridedDemand =
      input.width >= 320 &&
      input.height >= 180 &&
      !this.demandDiagnostics &&
      !input.accumulate &&
      !captureAmortizationOff("vsm.strided-receiver-demand");
    const strideControlWord = useStridedDemand ? (1 | (((input.filterPhase ?? 0) & 3) << 1)) >>> 0 : 0;
    const update = graph.add("VSM/update receiver demand constants", input, (data, _resources, context) => {
      (context.encoder as GPUCommandContext).writeBuffer(
        this.constants,
        0,
        packConstants(data, input.resources, strideControlWord),
        0,
        CONSTANT_BYTES
      );
      (context.encoder as GPUCommandContext).writeBuffer(
        data.resources.pageConstants!,
        0,
        packVsmSamplingConstants(data),
        0,
        CONSTANT_BYTES
      );
      (context.encoder as GPUCommandContext).copyBufferToBuffer(
        _resources.get(data.depthRange) as GPUBuffer,
        0,
        data.resources.pageConstants!,
        VSM_DEPTH_RANGE_BYTE_OFFSET,
        VSM_DEPTH_RANGE_BYTES
      );
      (context.encoder as GPUCommandContext).copyBufferToBuffer(
        _resources.get(data.depthRange) as GPUBuffer, 16, data.resources.pageConstants!,
        VSM_CASTER_BOUNDS_BYTE_OFFSET, 16
      );
      (context.encoder as GPUCommandContext).copyBufferToBuffer(
        _resources.get(data.depthRange) as GPUBuffer, 32, data.resources.pageConstants!, VSM_CASTER_DEPTH_BYTE_OFFSET, 16
      );
      (context.encoder as GPUCommandContext).copyBufferToBuffer(
        _resources.get(data.depthRange) as GPUBuffer, 32, this.constants, VSM_CASTER_DEPTH_BYTE_OFFSET, 16
      );
      (context.encoder as GPUCommandContext).copyBufferToBuffer(
        _resources.get(data.depthRange) as GPUBuffer,
        0,
        this.constants,
        VSM_DEPTH_RANGE_BYTE_OFFSET,
        VSM_DEPTH_RANGE_BYTES
      );
    });
    update.read(input.depthRange);
    const currentConstants = update.write(constants);
    const samplingConstants = update.write(sampling);
    const produce = graph.add("VSM/receiver demand", {}, (_data, resources, context) => {
      const command = context.encoder as GPUCommandContext;
      const demandBuffer = resources.get(demand) as GPUBuffer;
      const priorityBuffer = resources.get(priority) as GPUBuffer;
      const view = input.viewIdentity;
      const cfg=input.frame.settings??VSM_DEFAULT_SETTINGS;
      const smrtDomain=Boolean(effectiveVsmFilterMode(cfg)!=="point"&&cfg.debugView==="none")&&!captureAmortizationOff("revert.sun-smrt-primary");
      const state=input.viewState===undefined?undefined:[...input.viewState,Number(smrtDomain),cfg.lightSize,cfg.sunDirectionHysteresisRad];
      const priorDemand = this.committedDemand.get(demandBuffer);
      const phase = input.viewPhase ?? [];
      const matches = (left: readonly number[], right: readonly number[]) =>
        left.length === right.length && left.every((value, index) => value === right[index]);
      const sameDomain = state !== undefined && priorDemand !== undefined && priorDemand.view === view &&
        state.length === priorDemand.state.length && state.every((value, index) => value === priorDemand.state[index]);
      const knownPhase = sameDomain && priorDemand.phases.some((previous) => matches(previous, phase));
      const eligible = state !== undefined && view !== undefined && !input.accumulate &&
        !this.demandDiagnostics && !input.resources.spatialUpdated(command) && !input.resources.spatialDelta(command);
      const unchanged = eligible && sameDomain && (knownPhase || priorDemand.phases.length < 32);
      const minStaticPhases = useStridedDemand ? 4 : 2;
      const reusable = unchanged && (knownPhase || priorDemand.fullCovered || priorDemand.phases.length >= minStaticPhases);
      input.resources.recordDemandReuse(command, reusable);
      if (reusable) {
        return;
      }
      // Cold-start & static confirmation pass: run one full-res demand pass on cold start
      // (priorDemand === undefined) or when a strided domain holds unchanged for 1 frame
      // (100% pixel coverage in 1 shot instead of trickling new edge pages over 2..4 frames).
      const runColdFullRes = useStridedDemand && priorDemand === undefined && !input.accumulate;
      const runStaticFullRes = useStridedDemand && unchanged && !priorDemand.fullCovered;
      if (runStaticFullRes || runColdFullRes) {
        command.writeBuffer(this.constants, (VSM_CONTROL_WORD + 3) * 4, this.zeroStrideWord.buffer, 0, 4);
      }
      if (!input.accumulate && !unchanged) {
        command.clearBuffer(resources.get(minimumDepth) as GPUBuffer);
        const activeBuffer = resources.get(activeWords) as GPUBuffer;
        const reset = beginNativeComputePass(command, 209, { label: "VSM/reset previous demand" });
        const pipeline = this.resetPipeline.requirePrepared();
        reset.setPipeline(pipeline);
        reset.setBindGroup(
          0,
          this.bindGroups.create(this.device, {
            layout: pipeline.getBindGroupLayout(0),
            entries: [activeBuffer, demandBuffer, priorityBuffer, resources.get(admitted) as GPUBuffer,
              resources.get(peakPriority) as GPUBuffer].map(
              (buffer, binding) => ({ binding, resource: { buffer } })
            )
          })
        );
        reset.dispatchWorkgroupsIndirect(activeBuffer, 0);
        reset.end();
        // Reset summary/header only; old list contents are outside active count.
        command.clearBuffer(
          activeBuffer,
          0,
          (4 + Math.ceil(Math.ceil(profile.virtualEntryCount / 32) / 32)) * 4
        );
      } else if (!input.accumulate) {
        const pipeline = this.resetScores.requirePrepared();
        const activeBuffer = resources.get(activeWords) as GPUBuffer;
        const reset = beginNativeComputePass(command, 209, { label: "VSM/reset current scores" });
        reset.setPipeline(pipeline);
        reset.setBindGroup(0, this.bindGroups.create(this.device, {
          layout: pipeline.getBindGroupLayout(0),
          entries: [activeBuffer, demandBuffer, priorityBuffer].map((buffer, binding) =>
            ({ binding, resource: { buffer } }))
        }));
        reset.dispatchWorkgroupsIndirect(activeBuffer, 0);
        reset.end();
      }
      const group = this.bindGroups.create(this.device, {
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: resources.get(input.camera) as GPUBuffer } },
          { binding: 1, resource: resolveTextureView(resources.get(input.depth)) },
          { binding: 2, resource: resolveTextureView(resources.get(input.instanceId)) },
          { binding: 3, resource: { buffer: resources.get(currentConstants) as GPUBuffer } },
          { binding: 4, resource: { buffer: demandBuffer } },
          { binding: 8, resource: { buffer: priorityBuffer } },
          { binding: 9, resource: { buffer: resources.get(activeWords) as GPUBuffer } },
          { binding: 11, resource: { buffer: resources.get(minimumDepth) as GPUBuffer } },
          { binding: 13, resource: { buffer: resources.get(spatialCoverage) as GPUBuffer } },
          { binding: 14, resource: { buffer: resources.get(input.frameInstances) as GPUBuffer } },
          ...(diagnostic === undefined
            ? []
            : [{ binding: 7, resource: { buffer: resources.get(diagnostic) as GPUBuffer } }])
        ]
      });
      let pass = beginNativeComputePass(command, 209, { label: "VSM/receiver demand" });
      pass.setPipeline(this.pipeline.requirePrepared());
      pass.setBindGroup(0, group);
      const effectiveStrided = useStridedDemand && !runStaticFullRes && !runColdFullRes;
      const dispatchW = effectiveStrided ? Math.ceil(input.width / 2) : input.width;
      const dispatchH = effectiveStrided ? Math.ceil(input.height / 2) : input.height;
      pass.dispatchWorkgroups(...vsmReceiverDispatch(dispatchW, dispatchH));
      pass.end();
      if (input.transparentExecution) {
        const execution = input.transparentExecution;
        const geometry = input.transparentGeometry!;
        const dispatch = command.allocateTransientBuffer(
          GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT,
          16
        );
        execution.selectBatches(command, () => {
          const preparePipeline = this.transparentPrepare.requirePrepared();
          const tPass = beginNativeComputePass(command, 209, { label: "VSM/transparent receiver window" });
          tPass.setPipeline(preparePipeline);
          tPass.setBindGroup(
            0,
            this.bindGroups.create(this.device, {
              layout: preparePipeline.getBindGroupLayout(0),
              entries: [{ binding: 5, resource: { buffer: geometry.completion } }]
            })
          );
          tPass.setBindGroup(
            1,
            this.bindGroups.create(this.device, {
              layout: preparePipeline.getBindGroupLayout(1),
              entries: [{ binding: 0, resource: { buffer: dispatch } }]
            })
          );
          tPass.dispatchWorkgroups(1);
          tPass.setPipeline(this.transparentPipeline.requirePrepared());
          tPass.setBindGroup(
            0,
            this.bindGroups.create(this.device, {
              layout: this.transparentLayout,
              entries: [
                { binding: 0, resource: { buffer: resources.get(input.camera) as GPUBuffer } },
                { binding: 3, resource: { buffer: resources.get(currentConstants) as GPUBuffer } },
                { binding: 4, resource: { buffer: demandBuffer } },
                { binding: 5, resource: { buffer: geometry.completion } },
                { binding: 6, resource: { buffer: resources.get(input.instances) as GPUBuffer } },
                { binding: 8, resource: { buffer: priorityBuffer } },
                { binding: 9, resource: { buffer: resources.get(activeWords) as GPUBuffer } },
                { binding: 10, resource: { buffer: geometry.residentClusters } },
                { binding: 11, resource: { buffer: resources.get(minimumDepth) as GPUBuffer } },
                { binding: 13, resource: { buffer: resources.get(spatialCoverage) as GPUBuffer } }
              ]
            })
          );
          tPass.dispatchWorkgroupsIndirect(dispatch, 0);
          tPass.end();
        });
      }
      this.compactWords[6] = profile.virtualEntryCount;
      command.writeBuffer(
        this.compactConstants,
        0,
        this.compactWords.buffer,
        0,
        this.compactWords.byteLength
      );
      const compactPipe = this.compactPipeline.requirePrepared();
      const compactBg = this.bindGroups.create(this.device, {
        layout: compactPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.compactConstants } },
          { binding: 8, resource: { buffer: resources.get(activeWords) as GPUBuffer } }
        ]
      });
      const mergePipeline = this.mergeScores.requirePrepared();
      const mergeBg = this.bindGroups.create(this.device, {
        layout: mergePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: resources.get(activeWords) as GPUBuffer } },
          { binding: 1, resource: { buffer: demandBuffer } },
          { binding: 2, resource: { buffer: priorityBuffer } },
          { binding: 4, resource: { buffer: resources.get(peakPriority) as GPUBuffer } }
        ]
      });
      const vs=input.frame.settings??VSM_DEFAULT_SETTINGS;
      const isSoftPcss = effectiveVsmFilterMode(vs)==="soft-pcss"||
        (Boolean(effectiveVsmFilterMode(vs)!=="point"&&vs.debugView==="none")&&!captureAmortizationOff("revert.sun-smrt-primary"));
      pass = beginNativeComputePass(command, 209, { label: "VSM/media and coarse demand" });
      if (input.media !== undefined) {
        const media = this.mediaPipeline.requirePrepared();
        pass.setPipeline(media);
        pass.setBindGroup(
          0,
          this.bindGroups.create(this.device, {
            layout: media.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: resources.get(input.camera) as GPUBuffer } },
              { binding: 1, resource: resolveTextureView(resources.get(input.depth)) },
              { binding: 3, resource: { buffer: resources.get(currentConstants) as GPUBuffer } },
              { binding: 4, resource: { buffer: demandBuffer } },
              { binding: 8, resource: { buffer: priorityBuffer } },
              { binding: 9, resource: { buffer: resources.get(activeWords) as GPUBuffer } },
              { binding: 11, resource: { buffer: resources.get(minimumDepth) as GPUBuffer } },
              { binding: 13, resource: { buffer: resources.get(spatialCoverage) as GPUBuffer } },
              { binding: 34, resource: { buffer: resources.get(input.media.parameters) as GPUBuffer } },
              { binding: 35, resource: { buffer: resources.get(input.media.volumes) as GPUBuffer } }
            ]
          })
        );
        pass.dispatchWorkgroups(5, 3, 16);
      }
      pass.setBindGroup(0, group);
      pass.setPipeline(this.coarsePipeline.requirePrepared());
      pass.dispatchWorkgroups(profile.clipLevels);
      pass.setPipeline(compactPipe);
      pass.setBindGroup(0, compactBg);
      pass.dispatchWorkgroups(1);
      if (isSoftPcss) {
        const supportPrep = this.supportPreparePipeline.requirePrepared();
        pass.setPipeline(supportPrep);
        pass.setBindGroup(
          0,
          this.bindGroups.create(this.device, {
            layout: supportPrep.getBindGroupLayout(0),
            entries: [{ binding: 9, resource: { buffer: resources.get(activeWords) as GPUBuffer } }]
          })
        );
        pass.setBindGroup(
          1,
          this.bindGroups.create(this.device, {
            layout: supportPrep.getBindGroupLayout(1),
            entries: [{ binding: 0, resource: { buffer: this.supportIndirect } }]
          })
        );
        pass.dispatchWorkgroups(1);
        pass.end();
        command.copyBufferToBuffer(demandBuffer, 0, resources.get(receiverSeeds) as GPUBuffer, 0, demandBuffer.size);
        const supportPipeline = this.supportPipeline.requirePrepared();
        const support = beginNativeComputePass(command, 209, { label: "VSM/PCSS support dilation & merge" });
        support.setPipeline(supportPipeline);
        support.setBindGroup(0, this.bindGroups.create(this.device, {
          layout: supportPipeline.getBindGroupLayout(0),
          entries: [
            { binding: 3, resource: { buffer: resources.get(currentConstants) as GPUBuffer } },
            { binding: 4, resource: { buffer: demandBuffer } },
            { binding: 9, resource: { buffer: resources.get(activeWords) as GPUBuffer } },
            { binding: 11, resource: { buffer: resources.get(minimumDepth) as GPUBuffer } },
            { binding: 12, resource: { buffer: resources.get(receiverSeeds) as GPUBuffer } },
            { binding: 13, resource: { buffer: resources.get(spatialCoverage) as GPUBuffer } }
          ]
        }));
        support.dispatchWorkgroupsIndirect(this.supportIndirect, 0);
        support.setPipeline(compactPipe);
        support.setBindGroup(0, compactBg);
        support.dispatchWorkgroups(1);
        support.setPipeline(mergePipeline);
        support.setBindGroup(0, mergeBg);
        support.dispatchWorkgroupsIndirect(resources.get(activeWords) as GPUBuffer, 0);
        support.end();
      } else {
        pass.setPipeline(mergePipeline);
        pass.setBindGroup(0, mergeBg);
        pass.dispatchWorkgroupsIndirect(resources.get(activeWords) as GPUBuffer, 0);
        pass.end();
      }
      const owner = demandBuffer;
      const committedState = state?.slice();
      const committedPhases = unchanged ? [...priorDemand.phases, phase.slice()] : [phase.slice()];
      const committedFullCovered = runStaticFullRes || runColdFullRes || !useStridedDemand;
      command.onFinished.addOne(() => {
        this.commitDemand(owner, eligible ? view : undefined, committedState, committedPhases, committedFullCovered);
      });
    });
    produce.read(currentConstants);
    produce.read(spatialCoverage);
    produce.read(input.camera);
    produce.read(input.depth);
    produce.read(input.instanceId);
    produce.read(input.frameInstances);
    produce.read(input.instances);
    if (input.media !== undefined) {
      produce.read(input.media.parameters);
      produce.read(input.media.volumes);
    }
    for (const resource of input.transparentResources ?? []) {
      produce.read(resource);
    }
    produce.write(activeWords);
    produce.write(receiverSeeds);
    produce.write(minimumDepth);
    produce.write(admitted);
    produce.write(peakPriority);
    const producedDemand = produce.write(demand);
    const producedPriority = produce.write(priority);
    if (diagnostic !== undefined) {
      produce.write(diagnostic);
    }
    produce.make_side_effect();
    return {
      demand: producedDemand,
      priority: producedPriority,
      samplingConstants,
      generation: input.generation,
      capacity: profile.demandCapacity
    };
  }

  destroy(): void {
    this.bindGroups.clear();
    this.accounting?.destroyedPhysical(this.constants);
    this.constants.destroy();
    this.accounting?.destroyedPhysical(this.compactConstants);
    this.compactConstants.destroy();
    this.accounting?.destroyedPhysical(this.supportIndirect);
    this.supportIndirect.destroy();
    this.accounting?.destroyedPhysical(this.diagnosticWorkgroups);
    this.diagnosticWorkgroups?.destroy();
  }

  private readonly zeroStrideWord = new Uint32Array([0]);
  private readonly committedDemand = new WeakMap<GPUBuffer, {
    view: object;
    state: readonly number[];
    phases: readonly (readonly number[])[];
    fullCovered: boolean;
  }>();

  private commitDemand(
    buffer: GPUBuffer | null,
    view: object | undefined,
    state: readonly number[] | undefined,
    phases: readonly (readonly number[])[],
    fullCovered = false
  ): void {
    if (!buffer) return;
    if (view !== undefined && state !== undefined) this.committedDemand.set(buffer, { view, state, phases, fullCovered });
    else this.committedDemand.delete(buffer);
  }
}

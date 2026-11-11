import type { ViewGeometryExecution } from "../ViewGeometryExecution.js";
import { FOG_GRID_PIXEL_SIZE, FOG_DEPTH_SLICES } from "../../shaders/fog.js";
import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import { VSM_COMPACT_DEMAND_WORDS_WGSL } from "../../shaders/vsm_admission.js";
import { VSM_RESIDENCY_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import {
  VSM_DIMENSIONS_WORD,
  VSM_CONTROL_WORD,
  VSM_PARAMETERS_WORD,
  VSM_FOOTPRINT_WORD
} from "../../gpu/GpuVsmProjectionAbi.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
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
} from "../../shaders/vsm_receiver_demand.js";
import { VSM_DEFAULT_SETTINGS, VSM_DEBUG_VIEWS, effectiveVsmFilterMode } from "./VsmSettings.js";
import { VSM_FILTER_MODES, VSM_FILTER_NOISE_PHASES } from "../../gpu/GpuVsmFilterAbi.js";

export interface VsmReceiverDemandInputs {
  readonly viewIdentity?: object;
  readonly viewState?: readonly number[];
  readonly media?: ResourceId;
  readonly transparentCapacity?: number;
  readonly transparentExecution?: ViewGeometryExecution;
  readonly transparentGeometry?: NativeSurfaceGeometry;
  readonly transparentResources?: readonly ResourceId[];
  readonly width: number;
  readonly height: number;
  readonly camera: ResourceId;
  readonly instances: ResourceId;
  readonly meshletWork: ResourceId;
  readonly depthRange: ResourceId;
  readonly frame: VsmDirectionalFrameConstants;
  readonly depth: ResourceId;
  readonly visibilityKey: ResourceId;
  readonly resources: VsmResources;
  readonly generation: number;
  readonly filterNoiseWordOffset?: number;
  readonly filterPhase?: number;
  readonly temporal?: boolean;
  readonly accumulate?: boolean;
  /** Future cross-page filters must declare their finite worst-case radius.
   * This expands demand only; it does not enable an unimplemented filter. */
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

function packConstants(input: VsmReceiverDemandInputs, resources: VsmResources): ArrayBuffer {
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
    [resources.capabilities.clipLevels, input.generation >>> 0, resources.capabilities.demandCapacity, 0],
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
        : Math.min(Math.ceil((settings.lightSize ?? 1) * 2.5 + 4), resources.capabilities.pageSize);
  const radius = input.boundedFilterFootprintRadiusTexels ?? activeRadius;
  if (!Number.isFinite(radius) || radius < activeRadius || radius > resources.capabilities.pageSize) {
    throw new RangeError("VSM footprint must include all active taps and be at most one page in radius");
  }
  floats.set(
    [radius, activeRadius, settings.clipTransitionRatio, resources.capabilities.border],
    VSM_FOOTPRINT_WORD
  );
  return data;
}

/** Same projection ABI as raster. Biases stay in shadow texels until the
 * sampler scales by the actual level/mip world texel and stable inverse Z range. */
export function packVsmSamplingConstants(input: VsmReceiverDemandInputs): ArrayBuffer {
  const data = packConstants(input, input.resources);
  const floats = new Float32Array(data);
  const uints = new Uint32Array(data);
  const profile = input.resources.capabilities;
  uints.set(
    [profile.virtualPagesPerAxis, profile.pageSize, profile.border, profile.atlasPagesPerAxis],
    VSM_DIMENSIONS_WORD
  );
  const settings = input.frame.settings ?? VSM_DEFAULT_SETTINGS;
  const filterMode = effectiveVsmFilterMode(settings);
  const phase = input.filterPhase ?? 0;
  const noiseOffset = input.filterNoiseWordOffset ?? 0;
  const temporal = input.temporal ?? (input.filterPhase !== undefined ? input.filterPhase !== 0 : true);
  uints.set(
    [profile.clipLevels, input.generation, VSM_FILTER_MODES[filterMode], temporal ? 1 : 0],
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
  private readonly resetPipeline: PreparedComputePipeline;
  private readonly resetScores: PreparedComputePipeline;
  private readonly mergeScores: PreparedComputePipeline;
  private readonly compactPipeline: PreparedComputePipeline;
  private readonly compactConstants: GPUBuffer;
  private readonly compactWords = new Uint32Array(VSM_RESIDENCY_CONSTANT_BYTES / 4);
  private readonly bindGroups = new GpuBindGroupCache(8);
  private diagnosticWorkgroups: GPUBuffer | null = null;
  private readonly submittedViews = new WeakMap<VsmResources, {
    readonly view: object;
    readonly state: readonly number[];
  }>();

  constructor(
    private readonly device: GPUDevice,
    private readonly demandDiagnostics = false
  ) {
    this.constants = device.createBuffer({
      label: "VSM/receiver demand constants",
      size: CONSTANT_BYTES,
      usage:
        GPUBufferUsage.UNIFORM |
        GPUBufferUsage.COPY_DST |
        (this.demandDiagnostics ? GPUBufferUsage.COPY_SRC : 0)
    });
    this.layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        ...(this.demandDiagnostics
          ? [{ binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" as const } }]
          : [])
      ]
    });
    this.pipeline = new PreparedComputePipeline(device, {
      label: "VSM/receiver demand",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      compute: {
        module: device.createShaderModule({
          code: this.demandDiagnostics ? vsmReceiverDemandDiagnosticWgsl() : VSM_RECEIVER_DEMAND_WGSL
        }),
        entryPoint: "main"
      }
    });
    this.mediaPipeline = new PreparedComputePipeline(device, {
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: VSM_RECEIVER_DEMAND_WGSL }),
        entryPoint: "media_receivers"
      }
    });
    this.transparentPrepare = new PreparedComputePipeline(device, {
      label: "VSM/transparent actual count",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: VSM_RECEIVER_DEMAND_WGSL }),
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
        ...[4, 8, 9].map(
          (binding): GPUBindGroupLayoutEntry => ({
            binding,
            visibility: 4,
            buffer: { type: "storage" }
          })
        ),
        ...[5, 6, 10].map(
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
        module: device.createShaderModule({ code: VSM_RECEIVER_DEMAND_WGSL }),
        entryPoint: "transparent_bounds"
      }
    });
    this.compactConstants = device.createBuffer({
      label: "VSM/demand word dimensions",
      size: VSM_RESIDENCY_CONSTANT_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.compactPipeline = new PreparedComputePipeline(device, {
      label: "VSM/compact active demand words",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: VSM_COMPACT_DEMAND_WORDS_WGSL }),
        entryPoint: "compact_words"
      }
    });
    this.resetPipeline = new PreparedComputePipeline(device, {
      label: "VSM/reset active demand",
      layout: "auto",
      compute: { module: device.createShaderModule({ code: VSM_RESET_DEMAND_WGSL }), entryPoint: "main" }
    });
    this.resetScores = new PreparedComputePipeline(device, {
      label: "VSM/reset current receiver scores",
      layout: "auto",
      compute: { module: device.createShaderModule({ code: VSM_RESET_DEMAND_WGSL }), entryPoint: "reset_scores" }
    });
    this.mergeScores = new PreparedComputePipeline(device, {
      label: "VSM/merge complete receiver support",
      layout: "auto",
      compute: { module: device.createShaderModule({ code: VSM_RESET_DEMAND_WGSL }), entryPoint: "merge_scores" }
    });
    this.coarsePipeline = new PreparedComputePipeline(device, {
      label: "VSM/complete coarse coverage",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      compute: {
        module: device.createShaderModule({ code: VSM_RECEIVER_DEMAND_WGSL }),
        entryPoint: "mark_coarse"
      }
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
        this.diagnosticWorkgroups?.destroy();
        this.diagnosticWorkgroups = this.device.createBuffer({
          label: "Diagnostic/VSM receiver workgroups",
          size,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
        });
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
    const update = graph.add("VSM/update receiver demand constants", input, (data, _resources, context) => {
      (context.encoder as GPUCommandContext).writeBuffer(
        this.constants,
        0,
        packConstants(data, input.resources),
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
      const state = input.viewState;
      const submitted = this.submittedViews.get(input.resources);
      const unchanged = state !== undefined && submitted !== undefined && submitted.view === view &&
        state.length === submitted.state.length && state.every((value, index) => value === submitted.state[index]);
      if (!input.accumulate && !unchanged) {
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
          { binding: 2, resource: resolveTextureView(resources.get(input.visibilityKey)) },
          { binding: 3, resource: { buffer: resources.get(currentConstants) as GPUBuffer } },
          { binding: 4, resource: { buffer: demandBuffer } },
          { binding: 5, resource: { buffer: resources.get(input.meshletWork) as GPUBuffer } },
          { binding: 6, resource: { buffer: resources.get(input.instances) as GPUBuffer } },
          { binding: 8, resource: { buffer: priorityBuffer } },
          { binding: 9, resource: { buffer: resources.get(activeWords) as GPUBuffer } },
          ...(diagnostic === undefined
            ? []
            : [{ binding: 7, resource: { buffer: resources.get(diagnostic) as GPUBuffer } }])
        ]
      });
      let pass = beginNativeComputePass(command, 209, { label: "VSM/receiver demand" });
      pass.setPipeline(this.pipeline.requirePrepared());
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(...vsmReceiverDispatch(input.width, input.height));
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
          const prepare = beginNativeComputePass(command, 209, { label: "VSM/transparent window count" });
          prepare.setPipeline(preparePipeline);
          prepare.setBindGroup(
            0,
            this.bindGroups.create(this.device, {
              layout: preparePipeline.getBindGroupLayout(0),
              entries: [{ binding: 5, resource: { buffer: geometry.completion } }]
            })
          );
          prepare.setBindGroup(
            1,
            this.bindGroups.create(this.device, {
              layout: preparePipeline.getBindGroupLayout(1),
              entries: [{ binding: 0, resource: { buffer: dispatch } }]
            })
          );
          prepare.dispatchWorkgroups(1);
          prepare.end();
          const receiver = beginNativeComputePass(command, 209, { label: "VSM/transparent receiver window" });
          receiver.setPipeline(this.transparentPipeline.requirePrepared());
          receiver.setBindGroup(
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
                { binding: 10, resource: { buffer: geometry.residentClusters } }
              ]
            })
          );
          receiver.dispatchWorkgroupsIndirect(dispatch, 0);
          receiver.end();
        });
      }
      pass = beginNativeComputePass(command, 209, { label: "VSM/media and coarse demand" });
      if (input.media !== undefined) {
        const media = this.mediaPipeline.requirePrepared();
        pass.setPipeline(media);
        pass.setBindGroup(
          0,
          this.bindGroups.create(this.device, {
            layout: media.getBindGroupLayout(0),
            entries: [
              { binding: 3, resource: { buffer: resources.get(currentConstants) as GPUBuffer } },
              { binding: 4, resource: { buffer: demandBuffer } },
              { binding: 8, resource: { buffer: priorityBuffer } },
              { binding: 9, resource: { buffer: resources.get(activeWords) as GPUBuffer } },
              { binding: 34, resource: { buffer: resources.get(input.media) as GPUBuffer } }
            ]
          })
        );
        pass.dispatchWorkgroups(
          Math.ceil(input.width / FOG_GRID_PIXEL_SIZE / 8),
          Math.ceil(input.height / FOG_GRID_PIXEL_SIZE / 8),
          FOG_DEPTH_SLICES
        );
      }
      pass.setBindGroup(0, group);
      pass.setPipeline(this.coarsePipeline.requirePrepared());
      pass.dispatchWorkgroups(profile.clipLevels);
      pass.end();
      this.compactWords[6] = profile.virtualEntryCount;
      command.writeBuffer(
        this.compactConstants,
        0,
        this.compactWords.buffer,
        0,
        this.compactWords.byteLength
      );
      const compact = beginNativeComputePass(command, 209, { label: "VSM/compact active demand" });
      const pipeline = this.compactPipeline.requirePrepared();
      compact.setPipeline(pipeline);
      compact.setBindGroup(
        0,
        this.bindGroups.create(this.device, {
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: this.compactConstants } },
            { binding: 8, resource: { buffer: resources.get(activeWords) as GPUBuffer } }
          ]
        })
      );
      compact.dispatchWorkgroups(1);
      compact.end();
      const mergePipeline = this.mergeScores.requirePrepared();
      const merge = beginNativeComputePass(command, 209, { label: "VSM/stable receiver score support" });
      merge.setPipeline(mergePipeline);
      merge.setBindGroup(0, this.bindGroups.create(this.device, {
        layout: mergePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: resources.get(activeWords) as GPUBuffer } },
          { binding: 1, resource: { buffer: demandBuffer } },
          { binding: 2, resource: { buffer: priorityBuffer } },
          { binding: 4, resource: { buffer: resources.get(peakPriority) as GPUBuffer } }
        ]
      }));
      merge.dispatchWorkgroupsIndirect(resources.get(activeWords) as GPUBuffer, 0);
      merge.end();
      const owner = input.resources;
      command.onFinished.addOne(() => {
        if (view !== undefined && state !== undefined) {
          this.submittedViews.set(owner, { view, state });
        } else {
          this.submittedViews.delete(owner);
        }
      });
    });
    produce.read(currentConstants);
    produce.read(input.camera);
    produce.read(input.depth);
    produce.read(input.visibilityKey);
    produce.read(input.meshletWork);
    produce.read(input.instances);
    if (input.media !== undefined) {
      produce.read(input.media);
    }
    for (const resource of input.transparentResources ?? []) {
      produce.read(resource);
    }
    produce.write(activeWords);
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
    this.constants.destroy();
    this.compactConstants.destroy();
    this.diagnosticWorkgroups?.destroy();
  }
}

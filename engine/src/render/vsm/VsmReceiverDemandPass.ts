import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import { VSM_COMPACT_DEMAND_WORDS_WGSL } from "../../shaders/vsm_admission.js";
import { VSM_RESIDENCY_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import {
  VSM_DIMENSIONS_WORD,
  VSM_CONTROL_WORD,
  VSM_PARAMETERS_WORD,
  VSM_FOOTPRINT_WORD,
} from "../../gpu/GpuVsmProjectionAbi.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import {
  packVsmProjection,
  VSM_PROJECTION_CONSTANT_BYTES,
  VSM_DEPTH_RANGE_BYTE_OFFSET,
  VSM_DEPTH_RANGE_BYTES,
  VSM_IDENTITY_BYTE_OFFSET,
  type VsmDirectionalFrameConstants,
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
  vsmReceiverDemandDiagnosticWgsl,
} from "../../shaders/vsm_receiver_demand.js";
import { VSM_DEFAULT_SETTINGS, VSM_DEBUG_VIEWS } from "./VsmSettings.js";
import { VSM_PROFILES } from "../../gpu/GpuVsmFilterAbi.js";

export interface VsmReceiverDemandInputs {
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
  readonly geometry: NativeSurfaceGeometry;
  readonly frameGeometry: ResourceId;
  readonly frameInstances: ResourceId;
  readonly source: ResourceId;
  readonly payload: ResourceId;
  readonly product: ResourceId;
  readonly banks: readonly ResourceId[];
  readonly accumulate?: boolean;
}

export interface VsmDemandFrame {
  readonly guide: ResourceId;
  readonly spatial: ResourceId;
  readonly demand: ResourceId;
  readonly priority: ResourceId;
  readonly samplingConstants: ResourceId;
  readonly generation: number;
  readonly capacity: number;
}

const CONSTANT_BYTES = VSM_PROJECTION_CONSTANT_BYTES;
export function vsmReceiverDispatch(width: number, height: number, rate = 2): readonly [number, number] {
  if (
    (rate !== 1 && rate !== 2) ||
    !Number.isSafeInteger(width) ||
    width < 1 ||
    !Number.isSafeInteger(height) ||
    height < 1
  ) {
    throw new RangeError("VSM receiver demand extent is invalid");
  }
  return [Math.ceil(width / (8 * rate)), Math.ceil(height / (8 * rate))];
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
    VSM_DIMENSIONS_WORD,
  );
  uints.set(
    [
      resources.capabilities.clipLevels,
      input.generation >>> 0,
      resources.capabilities.demandCapacity,
      (input.frame.settings ?? VSM_DEFAULT_SETTINGS).quality === "fast" ? 2 : 1,
    ],
    VSM_CONTROL_WORD,
  );
  floats.set([1 / input.width, 1 / input.height, 1, 0], VSM_PARAMETERS_WORD);
  const settings = input.frame.settings ?? VSM_DEFAULT_SETTINGS;
  const activeRadius = 2;
  floats.set(
    [activeRadius, activeRadius, settings.clipTransitionRatio, resources.capabilities.border],
    VSM_FOOTPRINT_WORD,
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
    VSM_DIMENSIONS_WORD,
  );
  const settings = input.frame.settings ?? VSM_DEFAULT_SETTINGS;
  uints.set([profile.clipLevels, input.generation, VSM_PROFILES[settings.quality], 0], VSM_CONTROL_WORD);
  floats.set(
    [settings.angularBiasTexels, settings.depthBiasTexels, settings.clipTransitionRatio, 0],
    VSM_PARAMETERS_WORD,
  );
  uints[VSM_IDENTITY_BYTE_OFFSET / 4 + 2] = VSM_DEBUG_VIEWS[settings.debugView];
  uints[VSM_IDENTITY_BYTE_OFFSET / 4 + 3] = 0;
  return data;
}

/** GPU receiver demand producer. It never reads demand back or chooses work on CPU. */
export class VsmReceiverDemandPass {
  async preparePipelines(): Promise<void> {
    await Promise.all([
      this.pipeline.prepare(),
      this.coarsePipeline.prepare(),
      this.resetPipeline.prepare(),
      this.compactPipeline.prepare(),
    ]);
  }

  private readonly constants: GPUBuffer;
  private readonly geometryConstants: GPUBuffer;
  private readonly layout: GPUBindGroupLayout;
  private readonly pipeline: PreparedComputePipeline;
  private readonly coarsePipeline: PreparedComputePipeline;
  private readonly resetPipeline: PreparedComputePipeline;
  private readonly compactPipeline: PreparedComputePipeline;
  private readonly compactConstants: GPUBuffer;
  private readonly compactWords = new Uint32Array(VSM_RESIDENCY_CONSTANT_BYTES / 4);
  private readonly bindGroups = new GpuBindGroupCache(8);
  private diagnosticWorkgroups: GPUBuffer | null = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly demandDiagnostics = false,
  ) {
    if (
      device.limits.maxStorageBuffersPerShaderStage < (demandDiagnostics ? 14 : 13) ||
      device.limits.maxStorageTexturesPerShaderStage < 2
    ) {
      throw new RangeError("VSM receiver requires complete geometry/demand bindings and two guide outputs");
    }
    this.geometryConstants = device.createBuffer({
      label: "VSM/receiver geometry addresses",
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.constants = device.createBuffer({
      label: "VSM/receiver demand constants",
      size: CONSTANT_BYTES,
      usage:
        GPUBufferUsage.UNIFORM |
        GPUBufferUsage.COPY_DST |
        (this.demandDiagnostics ? GPUBufferUsage.COPY_SRC : 0),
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
        { binding: 10, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        ...[11, 12, 13, 14, 15, 16, 17, 18].map((binding) => ({
          binding,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "read-only-storage" as const },
        })),
        {
          binding: 19,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { format: "rgba32float", access: "write-only" },
        },
        {
          binding: 20,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { format: "rgba32uint", access: "write-only" },
        },
        ...(this.demandDiagnostics
          ? [{ binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" as const } }]
          : []),
      ],
    });
    this.pipeline = new PreparedComputePipeline(device, {
      label: "VSM/receiver demand",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      compute: {
        module: device.createShaderModule({
          code: this.demandDiagnostics ? vsmReceiverDemandDiagnosticWgsl() : VSM_RECEIVER_DEMAND_WGSL,
        }),
        entryPoint: "main",
      },
    });
    this.compactConstants = device.createBuffer({
      label: "VSM/demand word dimensions",
      size: VSM_RESIDENCY_CONSTANT_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.compactPipeline = new PreparedComputePipeline(device, {
      label: "VSM/compact active demand words",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: VSM_COMPACT_DEMAND_WORDS_WGSL }),
        entryPoint: "compact_words",
      },
    });
    this.resetPipeline = new PreparedComputePipeline(device, {
      label: "VSM/reset active demand",
      layout: "auto",
      compute: { module: device.createShaderModule({ code: VSM_RESET_DEMAND_WGSL }), entryPoint: "main" },
    });
    this.coarsePipeline = new PreparedComputePipeline(device, {
      label: "VSM/complete coarse coverage",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      compute: {
        module: device.createShaderModule({ code: VSM_RECEIVER_DEMAND_WGSL }),
        entryPoint: "mark_coarse",
      },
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
      input.width > Math.min(65535, Number(this.device.limits.maxTextureDimension2D)) ||
      input.height > Math.min(65535, Number(this.device.limits.maxTextureDimension2D)) ||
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
    const rate = (input.frame.settings ?? VSM_DEFAULT_SETTINGS).quality === "fast" ? 2 : 1;
    const workWidth = Math.ceil(input.width / rate);
    const workHeight = Math.ceil(input.height / rate);
    let diagnostic: ResourceId | undefined;
    if (this.demandDiagnostics) {
      const [groupsX, groupsY] = vsmReceiverDispatch(input.width, input.height, rate);
      const size = 16 + groupsX * groupsY * 16;
      if (size > this.device.limits.maxStorageBufferBindingSize || size > this.device.limits.maxBufferSize) {
        throw new RangeError("VSM demand diagnostic capacity exceeds device limits");
      }
      if (this.diagnosticWorkgroups?.size !== size) {
        this.diagnosticWorkgroups?.destroy();
        this.diagnosticWorkgroups = this.device.createBuffer({
          label: "Diagnostic/VSM receiver workgroups",
          size,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
        });
      }
      diagnostic = graph.import_resource(
        "Diagnostic/VSM receiver workgroups",
        { kind: "imported" },
        this.diagnosticWorkgroups,
      );
    }
    const constants = graph.import_resource(
      "VSM/receiver demand constants",
      { kind: "imported", label: "VSM receiver demand constants" },
      this.constants,
    );
    const demand = graph.import_resource(
      "VSM/demand",
      { kind: "imported", label: "VSM demand buffer" },
      demandBuffer,
    );
    const admitted = graph.import_resource(
      "VSM/previous admitted words",
      { kind: "imported" },
      input.resources.getBuffer("admittedPages")!,
    );
    const activeWords = graph.import_resource(
      "VSM/active demand words",
      { kind: "imported" },
      input.resources.getBuffer("demandWords")!,
    );
    const priority = graph.import_resource(
      "VSM/receiver screen benefit",
      { kind: "imported" },
      input.resources.getBuffer("receiverPriority")!,
    );
    if (!input.resources.pageConstants) {
      throw new Error("VSM sampling constants are unavailable");
    }
    const sampling = graph.import_resource(
      "VSM/sampling constants",
      { kind: "imported" },
      input.resources.pageConstants,
    );
    const geometryConstants = graph.import_resource(
      "VSM/receiver geometry addresses",
      { kind: "imported" },
      this.geometryConstants,
    );
    const update = graph.add("VSM/update receiver demand constants", input, (data, _resources, context) => {
      const addresses = new Uint32Array(12);
      addresses.set(data.geometry.source);
      addresses.set(data.geometry.sourcePayload, 4);
      addresses.set([data.width, data.height, 0, data.generation], 8);
      (context.encoder as GPUCommandContext).writeBuffer(this.geometryConstants, 0, addresses.buffer, 0, 48);
      (context.encoder as GPUCommandContext).writeBuffer(
        this.constants,
        0,
        packConstants(data, input.resources),
        0,
        CONSTANT_BYTES,
      );
      (context.encoder as GPUCommandContext).writeBuffer(
        data.resources.pageConstants!,
        0,
        packVsmSamplingConstants(data),
        0,
        CONSTANT_BYTES,
      );
      (context.encoder as GPUCommandContext).copyBufferToBuffer(
        _resources.get(data.depthRange) as GPUBuffer,
        0,
        data.resources.pageConstants!,
        VSM_DEPTH_RANGE_BYTE_OFFSET,
        VSM_DEPTH_RANGE_BYTES,
      );
      (context.encoder as GPUCommandContext).copyBufferToBuffer(
        _resources.get(data.depthRange) as GPUBuffer,
        0,
        this.constants,
        VSM_DEPTH_RANGE_BYTE_OFFSET,
        VSM_DEPTH_RANGE_BYTES,
      );
    });
    update.read(input.depthRange);
    const currentGeometry = update.write(geometryConstants);
    const currentConstants = update.write(constants);
    const samplingConstants = update.write(sampling);
    const produce = graph.add("VSM/receiver demand", {}, (_data, resources, context) => {
      const command = context.encoder as GPUCommandContext;
      const demandBuffer = resources.get(demand) as GPUBuffer;
      const priorityBuffer = resources.get(priority) as GPUBuffer;
      if (!input.accumulate) {
        const activeBuffer = resources.get(activeWords) as GPUBuffer;
        const reset = beginNativeComputePass(command, 209, { label: "VSM/reset previous demand" });
        const pipeline = this.resetPipeline.requirePrepared();
        reset.setPipeline(pipeline);
        reset.setBindGroup(
          0,
          this.bindGroups.create(this.device, {
            layout: pipeline.getBindGroupLayout(0),
            entries: [activeBuffer, demandBuffer, priorityBuffer, resources.get(admitted) as GPUBuffer].map(
              (buffer, binding) => ({ binding, resource: { buffer } }),
            ),
          }),
        );
        reset.dispatchWorkgroupsIndirect(activeBuffer, 0);
        reset.end();
        // Reset summary/header only; old list contents are outside active count.
        command.clearBuffer(
          activeBuffer,
          0,
          (4 + Math.ceil(Math.ceil(profile.virtualEntryCount / 32) / 32)) * 4,
        );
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
          { binding: 10, resource: { buffer: resources.get(currentGeometry) as GPUBuffer } },
          ...[input.source, input.payload, input.frameInstances, input.product, ...input.banks].map(
            (id, index) => ({
              binding: 11 + index,
              resource: { buffer: resources.get(id) as GPUBuffer },
            }),
          ),
          { binding: 19, resource: resolveTextureView(resources.get(guide)) },
          { binding: 20, resource: resolveTextureView(resources.get(spatial)) },
          ...(diagnostic === undefined
            ? []
            : [{ binding: 7, resource: { buffer: resources.get(diagnostic) as GPUBuffer } }]),
        ],
      });
      const pass = beginNativeComputePass(command, 209, { label: "VSM/receiver demand" });
      pass.setPipeline(this.pipeline.requirePrepared());
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(...vsmReceiverDispatch(input.width, input.height, rate));
      pass.setPipeline(this.coarsePipeline.requirePrepared());
      pass.dispatchWorkgroups(profile.clipLevels);
      pass.end();
      this.compactWords[6] = profile.virtualEntryCount;
      command.writeBuffer(
        this.compactConstants,
        0,
        this.compactWords.buffer,
        0,
        this.compactWords.byteLength,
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
            { binding: 8, resource: { buffer: resources.get(activeWords) as GPUBuffer } },
          ],
        }),
      );
      compact.dispatchWorkgroups(1);
      compact.end();
    });
    const guide = produce.create("VSM/receiver guide", {
      kind: "transient_texture",
      width: rate === 2 ? workWidth : 1,
      height: rate === 2 ? workHeight : 1,
      format: "rgba32float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    const spatial = produce.create("VSM/receiver spatial", {
      kind: "transient_texture",
      width: rate === 2 ? workWidth : 1,
      height: rate === 2 ? workHeight : 1,
      format: "rgba32uint",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    for (const id of [
      currentGeometry,
      input.source,
      input.payload,
      input.frameGeometry,
      input.frameInstances,
      input.product,
      ...input.banks,
    ]) {
      produce.read(id);
    }
    produce.read(currentConstants);
    produce.read(input.camera);
    produce.read(input.depth);
    produce.read(input.visibilityKey);
    produce.read(input.meshletWork);
    produce.read(input.instances);
    produce.write(activeWords);
    produce.write(admitted);
    const producedDemand = produce.write(demand);
    const producedPriority = produce.write(priority);
    if (diagnostic !== undefined) {
      produce.write(diagnostic);
    }
    produce.make_side_effect();
    return {
      guide,
      spatial,
      demand: producedDemand,
      priority: producedPriority,
      samplingConstants,
      generation: input.generation,
      capacity: profile.demandCapacity,
    };
  }

  destroy(): void {
    this.bindGroups.clear();
    this.geometryConstants.destroy();
    this.constants.destroy();
    this.compactConstants.destroy();
    this.diagnosticWorkgroups?.destroy();
  }
}

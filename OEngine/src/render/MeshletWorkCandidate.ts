import { beginNativeComputePass } from "../devtools/NativeScopes.js";
import { virtualGeometryShadowWorkWgsl } from "../shaders/virtual_geometry_work.js";
import { PreparedComputePipeline } from "../gpu/PreparedPipeline.js";
import { GPU_COUNTER_BYTE_SIZE, counterByteOffset } from "../debug/GpuFrameCounters.js";
import { HIERARCHY_LOD_ANCHOR_BYTES } from "../shaders/hierarchy_lod.js";
import type {
  ResourceAccounting,
  ResourceHandle as AccountingResourceHandle
} from "../gpu/ResourceAccounting.js";
import type { ShadeGPUCommandContext } from "../framegraph/ShadeGPUCommandContext.js";
import type { GpuAssetBindings } from "../gpu/GpuAssetStore.js";
import { planBoundedGpuWorkStream } from "../gpu/BoundedGpuWorkProtocol.js";
import { MESHLET_BUCKET_SETTINGS_STRIDE } from "../gpu/GpuMeshletRasterWorkAbi.js";
import {
  GPU_MESHLET_BUCKET_COUNT,
  GPU_MESHLET_DRAW_COUNT,
  GPU_MESHLET_RASTER_WORK_RECORD_STRIDE,
  GPU_MESHLET_WORK_QUEUE_HEADER_STRIDE,
  GPU_PRODUCT_MESHLET_WORK_SETTINGS_FLAGS,
  gpuMeshletWorkQueueByteLength,
  packGpuMeshletWorkQueueHeader
} from "../gpu/GpuMeshletRasterWorkAbi.js";
import type { GpuSceneBindings } from "../gpu/GpuScene.js";
import type { GeometryProductGpuBindingsV1 } from "../gpu/VirtualGeometryResidency.js";
import {
  GPU_DISPATCH_INDIRECT_ARGS_SIZE,
  GPU_WORK_QUEUE_HEADER_SCHEMA,
  GPU_VISIBLE_CLUSTER_RECORD_SCHEMA
} from "../gpu/GpuWorkGenerationAbi.js";
import { GPU_VISIBILITY_KEY_MAX_MESHLET_WORK_CAPACITY } from "../gpu/GpuVisibilityKeyAbi.js";
import {
  MESHLET_WORK_BUCKET_INDIRECT_SIZE,
  MESHLET_WORK_BUCKET_STATE_SIZE,
  MESHLET_WORK_COMPACTION_PORTABLE_WGSL,
  MESHLET_WORK_COMPACTION_SETTINGS_SIZE,
  MESHLET_WORK_COMPACTION_SUBGROUP_WGSL,
  type MeshletWorkCompactionPath
} from "../shaders/meshlet_work_compaction.js";
import { VIRTUAL_GEOMETRY_MESHLET_WORK_WGSL } from "../shaders/virtual_geometry_work.js";

const PREPARED_MESHLET_WORK_CANDIDATE = Symbol("PreparedMeshletWorkCandidate");

export interface MeshletWorkCandidateInputs {
  readonly camera: GPUBuffer;
  readonly visibleClusters: GPUBuffer;
  readonly visibleClusterCapacity: number;
  readonly capacity: number;
  readonly assets: GpuAssetBindings;
  readonly scene: GpuSceneBindings;
  readonly counterBuffer: GPUBuffer;
  readonly countersEnabled: boolean;
  readonly compactionPath?: "auto" | MeshletWorkCompactionPath;
}

export interface PreparedMeshletWorkCandidate {
  readonly [PREPARED_MESHLET_WORK_CANDIDATE]: true;
  readonly queue: GPUBuffer;
  readonly bucketStates: GPUBuffer | null;
  readonly drawIndirect: GPUBuffer;
  readonly bucketSettings: GPUBuffer | null;
  readonly bucketCount: number;
  readonly compactionPath: MeshletWorkCompactionPath;
  readonly capacity: number;
  readonly productMode?: boolean;
  readonly productBindings?: GeometryProductGpuBindingsV1;
  readonly productBanks?: readonly GPUBuffer[];
  /** Product expansion dispatch: actual VisibleCluster count, 2D flattened. */
  readonly expansionDispatch?: GPUBuffer;
}

interface CandidatePipelines {
  readonly prepare: PreparedComputePipeline;
  readonly generate: PreparedComputePipeline;
  readonly prepareRisk: PreparedComputePipeline;
  readonly classifyRisk: PreparedComputePipeline;
  readonly finalize: PreparedComputePipeline;
  readonly scatter: PreparedComputePipeline;
  readonly prepareValidation: PreparedComputePipeline;
  readonly validate: PreparedComputePipeline;
  readonly publish: PreparedComputePipeline;
}

interface CandidateState {
  camera: GPUBuffer;
  counterBuffer: GPUBuffer;
  countersEnabled: boolean;
  readonly settings: GPUBuffer;
  readonly staging: GPUBuffer;
  readonly queue: GPUBuffer;
  readonly bucketStates: GPUBuffer;
  readonly drawIndirect: GPUBuffer;
  readonly bucketSettings: GPUBuffer;
  readonly dispatch: GPUBuffer;
  readonly compactionPath: MeshletWorkCompactionPath;
  writeBindGroup: GPUBindGroup;
  consumeBindGroup: GPUBindGroup;
  riskBindGroup: GPUBindGroup;
  readonly inputs: Omit<
    MeshletWorkCandidateInputs,
    "camera" | "counterBuffer" | "countersEnabled" | "compactionPath"
  >;
  readonly buffers: readonly GPUBuffer[];
  readonly accounting: readonly AccountingResourceHandle[];
  destroyed: boolean;
}

const CANDIDATE_STATE = new WeakMap<object, CandidateState>();

/**
 * Owns the Step-2 non-production compact/bucket/indirect producer and GPU
 * validation consumer. Queue records are never mapped or read back by the CPU.
 */
export class MeshletWorkCandidate {
  async preparePipelines(path: "auto" | MeshletWorkCompactionPath = "auto"): Promise<void> {
    const selected = this.pipelines.get(this.resolveCompactionPath(path))!;
    await Promise.all(Object.values(selected).map((pipeline) => pipeline.prepare()));
  }

  private readonly writeLayout: GPUBindGroupLayout;
  private readonly consumeLayout: GPUBindGroupLayout;
  private readonly riskLayout: GPUBindGroupLayout;
  private readonly pipelines = new Map<MeshletWorkCompactionPath, CandidatePipelines>();
  private readonly prepared = new Set<PreparedMeshletWorkCandidate>();
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly resourceAccounting?: ResourceAccounting
  ) {
    const commonEntries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      {
        binding: 4,
        visibility: GPUShaderStage.COMPUTE,
        buffer: {
          type: "storage",
          minBindingSize: GPU_MESHLET_WORK_QUEUE_HEADER_STRIDE + GPU_MESHLET_RASTER_WORK_RECORD_STRIDE
        }
      },
      {
        binding: 6,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "uniform", minBindingSize: MESHLET_WORK_COMPACTION_SETTINGS_SIZE }
      },
      {
        binding: 7,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage", minBindingSize: GPU_COUNTER_BYTE_SIZE }
      },
      {
        binding: 8,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage", minBindingSize: MESHLET_WORK_BUCKET_STATE_SIZE }
      },
      {
        binding: 9,
        visibility: GPUShaderStage.COMPUTE,
        buffer: {
          type: "storage",
          minBindingSize: GPU_MESHLET_WORK_QUEUE_HEADER_STRIDE + GPU_MESHLET_RASTER_WORK_RECORD_STRIDE
        }
      },
      {
        binding: 10,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage", minBindingSize: MESHLET_WORK_BUCKET_INDIRECT_SIZE }
      }
    ];
    this.writeLayout = device.createBindGroupLayout({
      label: "ADR-0008 MeshletWork candidate write group0",
      entries: [
        ...commonEntries,
        {
          binding: 5,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "storage", minBindingSize: GPU_DISPATCH_INDIRECT_ARGS_SIZE }
        }
      ]
    });
    this.consumeLayout = device.createBindGroupLayout({
      label: "ADR-0008 MeshletWork candidate consume group0",
      entries: commonEntries
    });
    this.riskLayout = device.createBindGroupLayout({
      label: "ADR-0008 selective projection-risk classifier group1",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", minBindingSize: MESHLET_WORK_COMPACTION_SETTINGS_SIZE }
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          buffer: {
            type: "storage",
            minBindingSize: GPU_MESHLET_WORK_QUEUE_HEADER_STRIDE + GPU_MESHLET_RASTER_WORK_RECORD_STRIDE
          }
        },
        ...Array.from({ length: 6 }, (_, index) => ({
          binding: index + 3,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "read-only-storage" as GPUBufferBindingType }
        })),
        {
          binding: 9,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "storage", minBindingSize: MESHLET_WORK_BUCKET_STATE_SIZE }
        },
        {
          binding: 10,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "storage", minBindingSize: GPU_COUNTER_BYTE_SIZE }
        }
      ]
    });
    const writePipelineLayout = device.createPipelineLayout({
      label: "ADR-0008 MeshletWork candidate write layout",
      bindGroupLayouts: [this.writeLayout]
    });
    const consumePipelineLayout = device.createPipelineLayout({
      label: "ADR-0008 MeshletWork candidate consume layout",
      bindGroupLayouts: [this.consumeLayout]
    });
    const empty = device.createBindGroupLayout({
      label: "ADR-0008 selective projection-risk empty group0",
      entries: []
    });
    const riskPipelineLayout = device.createPipelineLayout({
      label: "ADR-0008 selective projection-risk layout",
      bindGroupLayouts: [empty, this.riskLayout]
    });
    this.pipelines.set(
      "portable",
      this.createPipelines(
        "portable",
        MESHLET_WORK_COMPACTION_PORTABLE_WGSL,
        writePipelineLayout,
        consumePipelineLayout,
        riskPipelineLayout
      )
    );
    if (device.features.has("subgroups")) {
      this.pipelines.set(
        "subgroup",
        this.createPipelines(
          "subgroup",
          MESHLET_WORK_COMPACTION_SUBGROUP_WGSL,
          writePipelineLayout,
          consumePipelineLayout,
          riskPipelineLayout
        )
      );
    }
  }

  prepare(inputs: MeshletWorkCandidateInputs): PreparedMeshletWorkCandidate {
    this.assertAlive();
    assertPositiveU32(inputs.visibleClusterCapacity, "visible Cluster capacity");
    assertPositiveU32(inputs.capacity, "MeshletWork capacity");
    if (inputs.capacity > GPU_VISIBILITY_KEY_MAX_MESHLET_WORK_CAPACITY) {
      throw new RangeError(
        `MeshletWork capacity ${inputs.capacity} exceeds VisibilityKey V2 capacity ` +
          `${GPU_VISIBILITY_KEY_MAX_MESHLET_WORK_CAPACITY}`
      );
    }
    const queueBytes = planMeshletWorkBuffer(inputs.capacity, this.device.limits, "MeshletWork candidate");
    const buffers: GPUBuffer[] = [];
    const accounting: AccountingResourceHandle[] = [];
    try {
      const compactionPath = this.resolveCompactionPath(inputs.compactionPath ?? "auto");
      const settings = this.createBuffer(
        {
          label: "ADR-0008 MeshletWork candidate settings",
          size: MESHLET_WORK_COMPACTION_SETTINGS_SIZE,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        },
        buffers,
        accounting,
        "uniform"
      );
      const staging = this.createBuffer(
        {
          label: "ADR-0008 correctness-critical MeshletWork compact staging queue",
          size: queueBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        },
        buffers,
        accounting,
        "work-queue"
      );
      const queue = this.createBuffer(
        {
          label: "ADR-0008 correctness-critical bucketed MeshletWork queue",
          size: queueBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
        },
        buffers,
        accounting,
        "work-queue"
      );
      const bucketStates = this.createBuffer(
        {
          label: "ADR-0008 MeshletWork bounded bucket states",
          size: MESHLET_WORK_BUCKET_STATE_SIZE,
          usage: GPUBufferUsage.STORAGE
        },
        buffers,
        accounting,
        "work-queue"
      );
      const drawIndirect = this.createBuffer(
        {
          label: "ADR-0008 MeshletWork complete bucket drawIndirect records",
          size: MESHLET_WORK_BUCKET_INDIRECT_SIZE,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT
        },
        buffers,
        accounting,
        "indirect"
      );
      const bucketSettings = this.createBuffer(
        {
          label: "ADR-0008 MeshletWork bucket dynamic settings",
          size: GPU_MESHLET_DRAW_COUNT * MESHLET_BUCKET_SETTINGS_STRIDE,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        },
        buffers,
        accounting,
        "uniform"
      );
      const dispatch = this.createBuffer(
        {
          label: "ADR-0008 MeshletWork candidate dispatchIndirect",
          size: GPU_DISPATCH_INDIRECT_ARGS_SIZE,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
        },
        buffers,
        accounting,
        "indirect"
      );
      const initialHeader = packGpuMeshletWorkQueueHeader({
        attemptedCount: 0,
        writtenCount: 0,
        consumedCount: 0,
        capacity: inputs.capacity,
        overflowCount: 0,
        generation: 0,
        invalidCount: 0
      });
      this.device.queue.writeBuffer(staging, 0, initialHeader);
      this.device.queue.writeBuffer(queue, 0, initialHeader);
      this.device.queue.writeBuffer(dispatch, 0, new Uint32Array([0, 1, 1]));
      const bucketSettingsData = new Uint32Array(
        (GPU_MESHLET_DRAW_COUNT * MESHLET_BUCKET_SETTINGS_STRIDE) / 4
      );
      for (let bucket = 0; bucket < GPU_MESHLET_DRAW_COUNT; bucket++) {
        const word = (bucket * MESHLET_BUCKET_SETTINGS_STRIDE) / 4;
        bucketSettingsData[word] = bucket;
        bucketSettingsData[word + 1] = this.device.features.has("indirect-first-instance") ? 1 : 0;
      }
      this.device.queue.writeBuffer(bucketSettings, 0, bucketSettingsData);
      this.writeSettings(settings, inputs.countersEnabled);
      const fixedInputs = Object.freeze({
        visibleClusters: inputs.visibleClusters,
        visibleClusterCapacity: inputs.visibleClusterCapacity,
        capacity: inputs.capacity,
        assets: inputs.assets,
        scene: inputs.scene
      });
      const bindGroups = this.createBindGroups(
        fixedInputs,
        staging,
        queue,
        bucketStates,
        drawIndirect,
        dispatch,
        settings,
        inputs.counterBuffer
      );
      const riskBindGroup = this.createRiskBindGroup(
        inputs.camera,
        fixedInputs,
        staging,
        bucketStates,
        settings,
        inputs.counterBuffer
      );
      const prepared = Object.freeze({
        [PREPARED_MESHLET_WORK_CANDIDATE]: true as const,
        queue,
        bucketStates,
        drawIndirect,
        bucketSettings,
        bucketCount: GPU_MESHLET_DRAW_COUNT,
        compactionPath,
        capacity: inputs.capacity
      });
      CANDIDATE_STATE.set(prepared, {
        camera: inputs.camera,
        counterBuffer: inputs.counterBuffer,
        countersEnabled: inputs.countersEnabled,
        settings,
        staging,
        queue,
        bucketStates,
        drawIndirect,
        bucketSettings,
        dispatch,
        compactionPath,
        writeBindGroup: bindGroups.write,
        consumeBindGroup: bindGroups.consume,
        riskBindGroup,
        inputs: fixedInputs,
        buffers,
        accounting,
        destroyed: false
      });
      this.prepared.add(prepared);
      return prepared;
    } catch (error) {
      buffers.forEach((buffer) => buffer.destroy());
      accounting.forEach((handle) => this.resourceAccounting?.destroyed(handle));
      throw error;
    }
  }

  rebind(
    prepared: PreparedMeshletWorkCandidate,
    binding: { camera: GPUBuffer; counterBuffer: GPUBuffer; countersEnabled: boolean }
  ): void {
    const state = this.requireState(prepared);
    if (
      state.camera === binding.camera &&
      state.counterBuffer === binding.counterBuffer &&
      state.countersEnabled === binding.countersEnabled
    )
      return;
    state.camera = binding.camera;
    state.counterBuffer = binding.counterBuffer;
    state.countersEnabled = binding.countersEnabled;
    this.writeSettings(state.settings, binding.countersEnabled);
    const bindGroups = this.createBindGroups(
      state.inputs,
      state.staging,
      state.queue,
      state.bucketStates,
      state.drawIndirect,
      state.dispatch,
      state.settings,
      state.counterBuffer
    );
    state.writeBindGroup = bindGroups.write;
    state.consumeBindGroup = bindGroups.consume;
    state.riskBindGroup = this.createRiskBindGroup(
      state.camera,
      state.inputs,
      state.staging,
      state.bucketStates,
      state.settings,
      state.counterBuffer
    );
  }

  encode(command: ShadeGPUCommandContext, prepared: PreparedMeshletWorkCandidate): void {
    const state = this.requireState(prepared);
    // Hierarchy leaf/triangle expansion has its own selection count. The native
    // meshlet route replaces it with validated candidates before reservation.
    if (state.countersEnabled) {
      command.gpu_encoder.clearBuffer(state.counterBuffer, counterByteOffset("geometryMeshletsSelected"), 4);
    }
    const pipelines = this.pipelines.get(state.compactionPath)!;
    this.encodeDirect(command.gpu_encoder, "prepare", pipelines.prepare, state.writeBindGroup, false);
    this.encodeDirect(
      command.gpu_encoder,
      `${state.compactionPath} compact`,
      pipelines.generate,
      state.consumeBindGroup,
      true,
      state.dispatch
    );
    this.encodeDirect(
      command.gpu_encoder,
      "prepare selective-risk dispatch",
      pipelines.prepareRisk,
      state.writeBindGroup,
      false
    );
    this.encodeRisk(command.gpu_encoder, pipelines.classifyRisk, state.riskBindGroup, state.dispatch);
    this.encodeDirect(
      command.gpu_encoder,
      "bucket prefix + indirect args",
      pipelines.finalize,
      state.writeBindGroup,
      false
    );
    this.encodeDirect(
      command.gpu_encoder,
      "bucket scatter",
      pipelines.scatter,
      state.consumeBindGroup,
      true,
      state.dispatch
    );
    this.encodeDirect(
      command.gpu_encoder,
      "prepare validation",
      pipelines.prepareValidation,
      state.writeBindGroup,
      false
    );
    this.encodeDirect(
      command.gpu_encoder,
      "validate",
      pipelines.validate,
      state.consumeBindGroup,
      true,
      state.dispatch
    );
    this.encodeDirect(
      command.gpu_encoder,
      "publish counters",
      pipelines.publish,
      state.consumeBindGroup,
      false
    );
  }

  release(prepared: PreparedMeshletWorkCandidate): void {
    const state = this.requireState(prepared);
    if (state.destroyed) return;
    state.destroyed = true;
    state.buffers.forEach((buffer) => buffer.destroy());
    state.accounting.forEach((handle) => this.resourceAccounting?.destroyed(handle));
    this.prepared.delete(prepared);
  }

  destroy(): void {
    if (this.destroyed) return;
    for (const prepared of [...this.prepared]) this.release(prepared);
    this.destroyed = true;
  }

  private createPipeline(
    module: GPUShaderModule,
    layout: GPUPipelineLayout,
    entryPoint: string
  ): PreparedComputePipeline {
    return new PreparedComputePipeline(this.device, {
      label: `ADR-0008 MeshletWork candidate/${entryPoint}`,
      layout,
      compute: { module, entryPoint }
    });
  }

  private createPipelines(
    path: MeshletWorkCompactionPath,
    code: string,
    writeLayout: GPUPipelineLayout,
    consumeLayout: GPUPipelineLayout,
    riskLayout: GPUPipelineLayout
  ): CandidatePipelines {
    const module = this.device.createShaderModule({
      label: `ADR-0008 MeshletWork ${path} compaction`,
      code
    });
    return Object.freeze({
      prepare: this.createPipeline(module, writeLayout, "prepare_meshlet_work_candidate"),
      generate: this.createPipeline(module, consumeLayout, "generate_meshlet_work_candidate"),
      prepareRisk: this.createPipeline(module, writeLayout, "prepare_meshlet_risk_dispatch"),
      classifyRisk: this.createPipeline(module, riskLayout, "classify_meshlet_projection_risk"),
      finalize: this.createPipeline(module, writeLayout, "finalize_meshlet_work_buckets"),
      scatter: this.createPipeline(module, consumeLayout, "scatter_meshlet_work_buckets"),
      prepareValidation: this.createPipeline(module, writeLayout, "prepare_meshlet_work_validation"),
      validate: this.createPipeline(module, consumeLayout, "validate_meshlet_work_candidate"),
      publish: this.createPipeline(module, consumeLayout, "publish_meshlet_work_candidate_counters")
    });
  }

  private createRiskBindGroup(
    camera: GPUBuffer,
    inputs: CandidateState["inputs"],
    staging: GPUBuffer,
    bucketStates: GPUBuffer,
    settings: GPUBuffer,
    counters: GPUBuffer
  ): GPUBindGroup {
    return this.device.createBindGroup({
      label: "ADR-0008 selective projection-risk bindings",
      layout: this.riskLayout,
      entries: [
        { binding: 0, resource: { buffer: camera } },
        { binding: 1, resource: { buffer: settings } },
        { binding: 2, resource: { buffer: staging } },
        { binding: 3, resource: { buffer: inputs.scene.instances } },
        { binding: 4, resource: { buffer: inputs.assets.geometryRecords } },
        { binding: 5, resource: { buffer: inputs.assets.meshletRecords } },
        { binding: 6, resource: { buffer: inputs.assets.meshletVertexIndices } },
        { binding: 7, resource: { buffer: inputs.assets.meshletTriangleIndices } },
        { binding: 8, resource: { buffer: inputs.assets.vertexStreamData } },
        { binding: 9, resource: { buffer: bucketStates } },
        { binding: 10, resource: { buffer: counters } }
      ]
    });
  }

  private encodeRisk(
    encoder: GPUCommandEncoder,
    pipeline: PreparedComputePipeline,
    bindGroup: GPUBindGroup,
    dispatch: GPUBuffer
  ): void {
    const pass = beginNativeComputePass(encoder, 123, {
      label: "ADR-0008 MeshletWork/selective projection-risk classification"
    });
    pass.setPipeline(pipeline.requirePrepared());
    pass.setBindGroup(1, bindGroup);
    pass.dispatchWorkgroupsIndirect(dispatch, 0);
    pass.end();
  }

  private resolveCompactionPath(requested: "auto" | MeshletWorkCompactionPath): MeshletWorkCompactionPath {
    if (requested === "subgroup" && !this.pipelines.has("subgroup")) {
      throw new Error("MeshletWork subgroup compaction was forced but the device lacks 'subgroups'");
    }
    return requested === "auto" ? (this.pipelines.has("subgroup") ? "subgroup" : "portable") : requested;
  }

  private createBindGroups(
    inputs: CandidateState["inputs"],
    staging: GPUBuffer,
    queue: GPUBuffer,
    bucketStates: GPUBuffer,
    drawIndirect: GPUBuffer,
    dispatch: GPUBuffer,
    settings: GPUBuffer,
    counters: GPUBuffer
  ): Readonly<{ write: GPUBindGroup; consume: GPUBindGroup }> {
    const commonEntries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: inputs.visibleClusters } },
      { binding: 1, resource: { buffer: inputs.assets.clusterRecords } },
      { binding: 2, resource: { buffer: inputs.assets.geometryRecords } },
      { binding: 3, resource: { buffer: inputs.assets.meshletRecords } },
      { binding: 4, resource: { buffer: staging } },
      { binding: 6, resource: { buffer: settings } },
      { binding: 7, resource: { buffer: counters } },
      { binding: 8, resource: { buffer: bucketStates } },
      { binding: 9, resource: { buffer: queue } },
      { binding: 10, resource: { buffer: drawIndirect } }
    ];
    return Object.freeze({
      write: this.device.createBindGroup({
        label: "ADR-0008 MeshletWork candidate write bindings",
        layout: this.writeLayout,
        entries: [...commonEntries, { binding: 5, resource: { buffer: dispatch } }]
      }),
      consume: this.device.createBindGroup({
        label: "ADR-0008 MeshletWork candidate consume bindings",
        layout: this.consumeLayout,
        entries: commonEntries
      })
    });
  }

  private encodeDirect(
    encoder: GPUCommandEncoder,
    phase: string,
    pipeline: PreparedComputePipeline,
    bindGroup: GPUBindGroup,
    indirect: boolean,
    dispatch?: GPUBuffer
  ): void {
    const pass = beginNativeComputePass(encoder, 124, {
      label: `ADR-0008 MeshletWork candidate/${phase}`
    });
    pass.setPipeline(pipeline.requirePrepared());
    pass.setBindGroup(0, bindGroup);
    if (indirect) pass.dispatchWorkgroupsIndirect(dispatch!, 0);
    else pass.dispatchWorkgroups(1, 1, 1);
    pass.end();
  }

  private writeSettings(settings: GPUBuffer, countersEnabled: boolean): void {
    this.device.queue.writeBuffer(
      settings,
      0,
      new Uint32Array([
        Number(this.device.limits.maxComputeWorkgroupsPerDimension),
        countersEnabled ? 1 : 0,
        this.device.features.has("indirect-first-instance") ? 1 : 0,
        0
      ])
    );
  }

  private createBuffer(
    descriptor: GPUBufferDescriptor,
    buffers: GPUBuffer[],
    accounting: AccountingResourceHandle[],
    category: "uniform" | "work-queue" | "indirect"
  ): GPUBuffer {
    const buffer = this.device.createBuffer(descriptor);
    buffers.push(buffer);
    const handle = this.resourceAccounting?.created({
      kind: "buffer",
      category: "transient",
      owner: "VisibilityWorkSet/MeshletWorkCandidate",
      bytes: Number(descriptor.size),
      label: descriptor.label?.toString()
    });
    if (handle !== undefined) accounting.push(handle);
    return buffer;
  }

  private requireState(prepared: PreparedMeshletWorkCandidate): CandidateState {
    this.assertAlive();
    const state = CANDIDATE_STATE.get(prepared);
    if (state === undefined || state.destroyed) {
      throw new Error("MeshletWork candidate was not prepared by this live owner");
    }
    return state;
  }

  private assertAlive(): void {
    if (this.destroyed) throw new Error("MeshletWorkCandidate is destroyed");
  }
}

/** S1 Product consumer: one bounded, fixed-width indirect route for decoded Groups. */
export class VirtualGeometryMeshletWorkCandidate {
  async preparePipelines(): Promise<void> {
    await Promise.all(
      [this.preparePipeline, this.pipeline, this.finalizePipeline].map((pipeline) => pipeline.prepare())
    );
  }

  private readonly accountingHandles = new Map<GPUBuffer, AccountingResourceHandle>();
  private readonly layout: GPUBindGroupLayout;
  private readonly dispatchLayout: GPUBindGroupLayout;
  private readonly shadowLayout: GPUBindGroupLayout;
  private readonly shadowGroups = new WeakMap<GPUBuffer, GPUBindGroup>();
  private readonly preparePipeline: PreparedComputePipeline;
  private readonly finalizePipeline: PreparedComputePipeline;
  private readonly pipeline: PreparedComputePipeline;
  private readonly prepared = new Set<PreparedMeshletWorkCandidate>();
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting,
    private readonly shadow = false
  ) {
    this.layout = device.createBindGroupLayout({
      label: "S1 Product MeshletWork layout",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: {
            type: "read-only-storage",
            minBindingSize: GPU_WORK_QUEUE_HEADER_SCHEMA.stride + GPU_VISIBLE_CLUSTER_RECORD_SCHEMA.stride
          }
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          buffer: {
            type: "storage",
            minBindingSize: GPU_MESHLET_WORK_QUEUE_HEADER_STRIDE + GPU_MESHLET_RASTER_WORK_RECORD_STRIDE
          }
        },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 16 } },
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "storage", minBindingSize: GPU_COUNTER_BYTE_SIZE }
        },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage", minBindingSize: 16 } },
        {
          binding: 5,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "read-only-storage", minBindingSize: 64 }
        },
        ...Array.from({ length: 4 }, (_, index) => ({
          binding: index + 6,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "read-only-storage" as GPUBufferBindingType, minBindingSize: 4 }
        })),
        {
          binding: 10,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "read-only-storage", minBindingSize: 176 }
        },
        { binding: 11, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 256 } },
        {
          binding: 12,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "read-only-storage", minBindingSize: HIERARCHY_LOD_ANCHOR_BYTES }
        }
      ]
    });
    const module = device.createShaderModule({
      label: "S1 Product MeshletWork shader",
      code: shadow ? virtualGeometryShadowWorkWgsl() : VIRTUAL_GEOMETRY_MESHLET_WORK_WGSL
    });
    this.dispatchLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage", minBindingSize: 12 } }
      ]
    });
    this.preparePipeline = new PreparedComputePipeline(device, {
      label: "Geometry/Product prepare actual dispatch",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout, this.dispatchLayout] }),
      compute: { module, entryPoint: "prepare_virtual_geometry_work" }
    });
    this.shadowLayout = device.createBindGroupLayout({
      entries: shadow
        ? [{ binding: 15, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }]
        : []
    });
    const pipelineLayout = device.createPipelineLayout({
      label: "S1 Product MeshletWork pipeline layout",
      bindGroupLayouts: shadow ? [this.layout, this.dispatchLayout, this.shadowLayout] : [this.layout]
    });
    this.pipeline = new PreparedComputePipeline(device, {
      label: "S1 Product MeshletWork pipeline",
      layout: pipelineLayout,
      compute: { module, entryPoint: "generate_virtual_geometry_work" }
    });
    this.finalizePipeline = new PreparedComputePipeline(device, {
      label: "Geometry/Product finalize work",
      layout: pipelineLayout,
      compute: { module, entryPoint: "finalize_virtual_geometry_work" }
    });
  }

  prepare(input: {
    readonly virtualGeometry: GeometryProductGpuBindingsV1;
    readonly visibleClusters: GPUBuffer;
    readonly viewUniform: GPUBuffer;
    readonly lodAnchors: GPUBuffer;
    readonly visibleClusterCapacity: number;
    readonly capacity: number;
    readonly counterBuffer: GPUBuffer;
    readonly countersEnabled: boolean;
    /** A bounded physical queue keeps failure sticky until cold workset recreation. */
    readonly stickyFailure?: boolean;
    readonly scene: GpuSceneBindings;
  }): PreparedMeshletWorkCandidate {
    this.assertAlive();
    if (input.virtualGeometry.banks.length === 0 || input.virtualGeometry.banks.length > 4) {
      throw new RangeError("S1 Product MeshletWork requires one to four resident banks");
    }
    if (!Number.isInteger(input.visibleClusterCapacity) || input.visibleClusterCapacity <= 0) {
      throw new RangeError("S1 Product visible cluster capacity must be positive");
    }
    if (
      !Number.isInteger(input.capacity) ||
      input.capacity <= 0 ||
      input.capacity > GPU_VISIBILITY_KEY_MAX_MESHLET_WORK_CAPACITY
    ) {
      throw new RangeError("S1 Product MeshletWork capacity is invalid");
    }
    if (input.visibleClusterCapacity > Number(this.device.limits.maxComputeWorkgroupsPerDimension) ** 2) {
      throw new RangeError("Product visible cluster capacity exceeds the 2D dispatch grid");
    }
    const queueBytes = planMeshletWorkBuffer(input.capacity, this.device.limits, "Product MeshletWork");
    const buffers: GPUBuffer[] = [];
    const make = (descriptor: GPUBufferDescriptor): GPUBuffer => {
      const buffer = this.device.createBuffer(descriptor);
      buffers.push(buffer);
      const handle = this.accounting?.created({
        kind: "buffer",
        category: "work-cache",
        owner: "Geometry/ProductMeshletWork",
        bytes: descriptor.size,
        label: descriptor.label
      });
      if (handle) this.accountingHandles.set(buffer, handle);
      return buffer;
    };
    try {
      const queue = make({
        label: "S1 Product MeshletWork queue",
        size: queueBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
      const drawIndirect = make({
        label: "S1 Product MeshletWork drawIndirect",
        size: 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      });
      const settings = make({
        label: "S1 Product MeshletWork settings",
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      const dispatch = make({
        label: "Geometry/Product actual expansion dispatch",
        size: GPU_DISPATCH_INDIRECT_ARGS_SIZE,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      // WebGPU forbids a writable storage buffer and an indirect read of the
      // same buffer in one synchronization scope. Publish the GPU-produced
      // dispatch arguments through a separate indirect-only buffer.
      const indirect = make({
        label: "Geometry/Product actual expansion indirect",
        size: GPU_DISPATCH_INDIRECT_ARGS_SIZE,
        usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      });
      const dispatchGroup = this.device.createBindGroup({
        layout: this.dispatchLayout,
        entries: [{ binding: 0, resource: { buffer: dispatch } }]
      });
      const banks: GPUBuffer[] = [...input.virtualGeometry.banks];
      while (banks.length < 4) {
        banks.push(
          make({
            label: "S1 Product MeshletWork empty bank",
            size: 4,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
          })
        );
      }
      this.device.queue.writeBuffer(
        queue,
        0,
        packGpuMeshletWorkQueueHeader({
          attemptedCount: 0,
          writtenCount: 0,
          consumedCount: 0,
          capacity: input.capacity,
          overflowCount: 0,
          generation: 0,
          invalidCount: 0
        })
      );
      this.device.queue.writeBuffer(
        settings,
        0,
        new Uint32Array([
          (input.countersEnabled ? GPU_PRODUCT_MESHLET_WORK_SETTINGS_FLAGS.Counters : 0) |
            (input.stickyFailure ? GPU_PRODUCT_MESHLET_WORK_SETTINGS_FLAGS.StickyFailure : 0),
          input.virtualGeometry.productGeneration,
          input.visibleClusterCapacity,
          Number(this.device.limits.maxComputeWorkgroupsPerDimension)
        ])
      );
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: input.visibleClusters } },
        { binding: 1, resource: { buffer: queue } },
        { binding: 2, resource: { buffer: settings } },
        { binding: 3, resource: { buffer: input.counterBuffer } },
        { binding: 4, resource: { buffer: drawIndirect } },
        { binding: 5, resource: { buffer: input.virtualGeometry.metadata } },
        ...banks.map((buffer, index) => ({ binding: index + 6, resource: { buffer } })),
        { binding: 10, resource: { buffer: input.scene.instances } },
        { binding: 11, resource: { buffer: input.viewUniform } },
        { binding: 12, resource: { buffer: input.lodAnchors } }
      ];
      const bindGroup = this.device.createBindGroup({
        label: "S1 Product MeshletWork bindings",
        layout: this.layout,
        entries
      });
      const prepared = Object.freeze({
        [PREPARED_MESHLET_WORK_CANDIDATE]: true as const,
        queue,
        bucketStates: null,
        drawIndirect,
        bucketSettings: null,
        bucketCount: 0,
        compactionPath: "portable" as const,
        capacity: input.capacity,
        productMode: true as const,
        productBindings: input.virtualGeometry,
        productBanks: Object.freeze(banks),
        expansionDispatch: dispatch
      });
      PRODUCT_CANDIDATE_STATE.set(prepared, {
        queue,
        drawIndirect,
        settings,
        dispatch,
        indirect,
        dispatchGroup,
        bindGroup,
        entries,
        counterBuffer: input.counterBuffer,
        countersEnabled: input.countersEnabled,
        stickyFailure: input.stickyFailure ?? false,
        ownedBankBegin: input.virtualGeometry.banks.length,
        banks: Object.freeze(banks),
        visibleClusterCapacity: input.visibleClusterCapacity,
        destroyed: false
      });
      this.prepared.add(prepared);
      return prepared;
    } catch (error) {
      for (const buffer of buffers) this.destroyBuffer(buffer);
      throw error;
    }
  }

  rebind(
    prepared: PreparedMeshletWorkCandidate,
    input: {
      counterBuffer: GPUBuffer;
      countersEnabled: boolean;
    }
  ): void {
    const state = this.requireState(prepared);
    if (state.countersEnabled !== input.countersEnabled) {
      this.device.queue.writeBuffer(
        state.settings,
        0,
        new Uint32Array([
          (input.countersEnabled ? GPU_PRODUCT_MESHLET_WORK_SETTINGS_FLAGS.Counters : 0) |
            (state.stickyFailure ? GPU_PRODUCT_MESHLET_WORK_SETTINGS_FLAGS.StickyFailure : 0)
        ])
      );
      state.countersEnabled = input.countersEnabled;
    }
    if (state.counterBuffer !== input.counterBuffer) {
      state.entries[3] = { binding: 3, resource: { buffer: input.counterBuffer } };
      state.bindGroup = this.device.createBindGroup({
        label: "S1 Product MeshletWork bindings",
        layout: this.layout,
        entries: state.entries
      });
      state.counterBuffer = input.counterBuffer;
    }
  }

  encode(
    command: ShadeGPUCommandContext,
    prepared: PreparedMeshletWorkCandidate,
    shadowTiles?: GPUBuffer
  ): void {
    const state = this.requireState(prepared);
    if (state.countersEnabled) {
      command.gpu_encoder.clearBuffer(state.counterBuffer, counterByteOffset("geometryMeshletsSelected"), 4);
    }
    const prepare = beginNativeComputePass(command.gpu_encoder, 125, {
      label: "S1 Product MeshletWork prepare"
    });
    prepare.setPipeline(this.preparePipeline.requirePrepared());
    prepare.setBindGroup(0, state.bindGroup);
    prepare.setBindGroup(1, state.dispatchGroup);
    prepare.dispatchWorkgroups(1, 1, 1);
    prepare.end();
    command.gpu_encoder.copyBufferToBuffer(
      state.dispatch,
      0,
      state.indirect,
      0,
      GPU_DISPATCH_INDIRECT_ARGS_SIZE
    );
    const pass = beginNativeComputePass(command.gpu_encoder, 126, {
      label: "S1 Product MeshletWork expansion"
    });
    pass.setPipeline(this.pipeline.requirePrepared());
    pass.setBindGroup(0, state.bindGroup);
    if (this.shadow) {
      if (!shadowTiles) {
        throw new Error("Shadow Product LOD requires the selected dirty pyramid");
      }
      pass.setBindGroup(1, state.dispatchGroup);
      let group = this.shadowGroups.get(shadowTiles);
      if (!group) {
        group = this.device.createBindGroup({
          layout: this.shadowLayout,
          entries: [{ binding: 15, resource: { buffer: shadowTiles } }]
        });
        this.shadowGroups.set(shadowTiles, group);
      }
      pass.setBindGroup(2, group);
    }
    pass.dispatchWorkgroupsIndirect(state.indirect, 0);
    pass.setPipeline(this.finalizePipeline.requirePrepared());
    pass.dispatchWorkgroups(1, 1, 1);
    pass.end();
  }

  release(prepared: PreparedMeshletWorkCandidate): void {
    const state = PRODUCT_CANDIDATE_STATE.get(prepared);
    if (state === undefined || state.destroyed) return;
    state.destroyed = true;
    this.destroyBuffer(state.queue);
    this.destroyBuffer(state.drawIndirect);
    this.destroyBuffer(state.settings);
    this.destroyBuffer(state.dispatch);
    this.destroyBuffer(state.indirect);
    for (const bank of state.banks.slice(state.ownedBankBegin)) this.destroyBuffer(bank);
    PRODUCT_CANDIDATE_STATE.delete(prepared);
    this.prepared.delete(prepared);
  }

  destroy(): void {
    if (this.destroyed) return;
    for (const prepared of [...this.prepared]) this.release(prepared);
    this.destroyed = true;
  }

  private requireState(prepared: PreparedMeshletWorkCandidate): ProductCandidateState {
    const state = PRODUCT_CANDIDATE_STATE.get(prepared);
    if (state === undefined || state.destroyed || !prepared.productMode) {
      throw new Error("S1 Product MeshletWork is stale or invalid");
    }
    return state;
  }

  private destroyBuffer(buffer: GPUBuffer): void {
    buffer.destroy();
    const handle = this.accountingHandles.get(buffer);
    if (handle) this.accounting?.destroyed(handle);
    this.accountingHandles.delete(buffer);
  }

  private assertAlive(): void {
    if (this.destroyed) throw new Error("S1 Product MeshletWork candidate is destroyed");
  }
}

interface ProductCandidateState {
  readonly queue: GPUBuffer;
  readonly drawIndirect: GPUBuffer;
  readonly settings: GPUBuffer;
  readonly dispatch: GPUBuffer;
  readonly indirect: GPUBuffer;
  readonly dispatchGroup: GPUBindGroup;
  bindGroup: GPUBindGroup;
  readonly entries: GPUBindGroupEntry[];
  counterBuffer: GPUBuffer;
  countersEnabled: boolean;
  readonly stickyFailure: boolean;
  readonly ownedBankBegin: number;
  readonly banks: readonly GPUBuffer[];
  readonly visibleClusterCapacity: number;
  destroyed: boolean;
}

const PRODUCT_CANDIDATE_STATE = new WeakMap<object, ProductCandidateState>();

function planMeshletWorkBuffer(capacity: number, limits: GPUSupportedLimits, name: string): number {
  const plan = planBoundedGpuWorkStream({
    name,
    producer: "MeshletWorkCandidate GPU generation",
    gpuConsumer: "MeshletBucketRaster drawIndirect and Surface resolve",
    elementAbi: "OEngineMeshletRasterWork/v1",
    capacity,
    elementBytes: GPU_MESHLET_RASTER_WORK_RECORD_STRIDE,
    prefixBytes: GPU_MESHLET_WORK_QUEUE_HEADER_STRIDE,
    counters: ["attempted", "written", "overflow", "consumed", "invalid"],
    overflow: "suppress-indirect-output",
    execution: "draw-indirect",
    maxBufferBytes: Number(limits.maxBufferSize),
    maxStorageBindingBytes: Number(limits.maxStorageBufferBindingSize)
  });
  if (plan.bufferBytes !== gpuMeshletWorkQueueByteLength(capacity)) {
    throw new Error(`${name} control plan differs from its physical ABI`);
  }
  return plan.bufferBytes;
}

function assertPositiveU32(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 0xffffffff) {
    throw new RangeError(`${label} must be a positive u32`);
  }
}

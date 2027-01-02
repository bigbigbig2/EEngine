import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import { noteProductionPipelineExecuted } from "../../gpu/RuntimePipelineAudit.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GpuNativeMaterialPublication } from "../../gpu/GpuNativeMaterialPublication.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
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
  SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL,
  SEPARATE_TRANSLUCENCY_SORT_WGSL
} from "../../shaders/native/native_transparency.js";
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

interface Allocation {
  readonly geometry: NativeSurfaceGeometry;
  readonly publication: GpuNativeMaterialPublication;
  readonly separateView: GPUBuffer;
  readonly separateParameters: GPUBuffer;
  readonly separateShadingView: GPUBuffer;
  readonly routes: readonly GPUBuffer[];
  readonly inputs: readonly GPUBuffer[];
  readonly handles: readonly ResourceHandle[];
}

/** Bounded on-demand SeparateTranslucency owner per View (0 B / 0 Pass when scene has 0 transparent instances). */
export class NativeTransparency {
  private state: Allocation | null = null;
  private readonly groups = new GpuBindGroupCache();
  private lastFence: Promise<void> = Promise.resolve();
  private readonly retired = new Set<Allocation>();
  private stopped = false;

  readonly airSampler: GPUSampler;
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

  get separateCompositeTelemetry() {
    return this.lastSeparateTelemetry;
  }
  constructor(private readonly graphics: GraphicsContext) {
    this.airSampler = graphics.samplers.obtain({ minFilter: "linear", magFilter: "linear" });
  }

  async preparePipelines(): Promise<void> {
    await this.prepareSeparatePipelines();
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
        (route) => route.order === "separate" && route.program.virtualTextures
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

    const hasSharedShadow = frame.lightingEntries.some(
      (entry) => entry.binding === NATIVE_SHARED_SHADOW_VOLUME_BINDING
    );
    const lightingEntries = [
      ...frame.lightingEntries,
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
      if (route.order !== "separate") {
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
        noteProductionPipelineExecuted(device, this.separateSortPipeline);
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
        if (route.order !== "separate") {
          continue;
        }
        if (first) {
          separateRoutes++;
        }

        const compiled=frame.publication.forwardPipeline(bin);
        const descriptor=route.descriptor;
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
            noteProductionPipelineExecuted(device, compiled.pipelines[0]!);
            pass.setPipeline(compiled.pipelines[0]!);
            pass.drawIndirect(frame.execution.binControl, indirectOffset);
            indirectDraws++;
          } else {
            // Double-sided hollow-shell self-sorting in 1 RenderPass:
            // inner backfaces (cullMode: "front") first, then outer frontfaces (cullMode: "back").
            noteProductionPipelineExecuted(device, compiled.pipelines[1]!);
            pass.setPipeline(compiled.pipelines[1]!);
            pass.drawIndirect(frame.execution.binControl, indirectOffset);
            noteProductionPipelineExecuted(device, compiled.pipelines[0]!);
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
      void this.prepareSeparatePipelines().catch(() => undefined);
      throw new Error("Current Separate Translucency composite pipeline is unavailable");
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
    const revertR5 = false;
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

    const velAccumTex = frame.separateVelAccum;
    const depthMaxTex = frame.separateDepthMax;
    if (velAccumTex === undefined || depthMaxTex === undefined) {
      throw new Error("Separate Translucency temporal reconstruction requires actual motion/depth products");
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
    try {
      return {
        geometry,
        publication,
        separateView: make(new Uint32Array(40)),
        separateParameters: make(new Float32Array(4)),
        separateShadingView: make(new Uint32Array(4)),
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
      state.separateView,
      state.separateParameters,
      state.separateShadingView,
      ...state.routes,
      ...state.inputs
    ].forEach((buffer) => buffer.destroy());
    state.handles.forEach((handle) => this.graphics.resource_accounting.destroyed(handle));
    this.retired.delete(state);
  }

  releaseFrameResources(completion: Promise<void>): void {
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

/**
 * W5 + W7 Shared Per-View Top-Down Orthographic `PrecipitationOcclusionMap` Pass.
 *
 * - Lazily allocates a 512x512 depth32float (1.00 MiB) camera-following texel-snapped depth map
 *   covering 80 m x 80 m XZ and [camY - 60 m, camY + 120 m] Y in Reverse-Z (1.0 = top, 0.0 = bottom).
 * - Reuses `ViewGeometryExecution` (raster = false, sharing `mainExecution.instances`) + a single
 *   vertex-only depth pipeline (`cullMode: "none"`) so both procedural `Mesh` and streamed Virtual
 *   Geometry roofs/archways are covered automatically without depending on GI.
 * - Incremental update gate: only redraws when camera moves > 8 m XZ or > 16 m Y, or when scene
 *   geometry / transform / streaming revisions change -> 0.00 ms on 95%+ steady frames.
 * - Strict Anchor A5: 0 GPU passes and 0 B allocated when precipitation, wetness, and snow are all 0.
 */
import { beginNativeComputePass, beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GEOMETRY_PAGE_DEMAND_MAX_PRIORITY } from "../../gpu/GeometryPageDemandAbiV1.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { GpuSceneBindings } from "../../gpu/GpuScene.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import { PreparedComputePipeline, PreparedRenderPipeline } from "../../gpu/PreparedPipeline.js";
import { estimateTextureBytes, type ResourceHandle } from "../../gpu/ResourceAccounting.js";
import {
  computePrecipitationOcclusionAnchor,
  packSurfaceWeatherUniform,
  PRECIPITATION_OCCLUSION_BYTES,
  PRECIPITATION_OCCLUSION_MAX_CLUSTER_VERTICES,
  PRECIPITATION_OCCLUSION_SIZE,
  PRECIPITATION_OCCLUSION_VIEW_UNIFORM_BYTES,
  precipitationOcclusionDepthWgsl,
  PRECIPITATION_OCCLUSION_PACK_WGSL,
  PRECIPITATION_OCCLUSION_PREPARE_INDIRECT_WGSL,
  PRECIPITATION_WEATHER_PACKED_TOTAL_BYTES,
  shouldRedrawPrecipitationOcclusion,
  SURFACE_WEATHER_UNIFORM_BYTES,
  WORLD_WEATHER_CLIPMAP_BYTES,
  WORLD_WEATHER_CLIPMAP_UNIFORM_BYTES,
  WORLD_WEATHER_CLIPMAP_UPDATE_WGSL,
  type PrecipitationOcclusionAnchor,
} from "../../shaders/atmosphere/precipitation.js";
import { ViewGeometryExecution } from "../ViewGeometryExecution.js";

import { activeGeometryBankCount } from "../../gpu/GeometryProductBytePool.js";

export interface PrecipitationOcclusionStageInput {
  readonly active: boolean;
  readonly cameraPositionWorld: readonly [number, number, number];
  readonly worldToUnit: number;
  readonly wetness: number;
  readonly puddleLevel: number;
  readonly snowAccumulation: number;
  readonly rainIntensity: number;
  readonly timeSeconds: number;
  readonly deltaSeconds?: number;
  readonly revertClipmapCoat?: boolean;
  readonly snowSlopeThreshold?: number;
  readonly puddleScale?: number;
  readonly rippleIntensity?: number;
  readonly porosityDefault?: number;
  readonly sparkleIntensity?: number;
  readonly sceneRevision: number;
  readonly instanceRevision: number;
  readonly streamingRevision: number;
  readonly runtime: GpuRenderWorldRuntime | null;
  readonly sceneBindings: GpuSceneBindings | null;
  readonly mainExecution: ViewGeometryExecution | null;
  readonly cameraBuffer: GPUBuffer | null;
  readonly demandFrameIndex?: number;
}

export interface PrecipitationOcclusionFrame {
  readonly active: boolean;
  readonly needsRedraw: boolean;
  readonly clipmapCoatEnabled: boolean;
  readonly hasGeometry: boolean;
  readonly anchor: PrecipitationOcclusionAnchor;
  readonly depthTexture: GPUTexture;
  readonly depthView: GPUTextureView;
  readonly packedDepthBuffer: GPUBuffer;
  readonly surfaceWeatherBuffer: GPUBuffer;
  readonly bytes: number;
  readonly redrawCount: number;
  readonly mainExecution: ViewGeometryExecution | null;
  readonly runtime: GpuRenderWorldRuntime | null;
  readonly demandFrameIndex: number;
  /** Quantized (1/16 step) surface weather state key for GI SurfaceCache invalidation on dry<->wet/snow transitions. */
  readonly surfaceStateKey: number;
}

interface OcclusionExecutionRecord {
  readonly runtimeHandle: unknown;
  readonly sceneBuffer: GPUBuffer;
  readonly productEpoch: string;
  readonly materialPublication: object;
  readonly mainInstances: GPUBuffer;
  readonly cameraBuffer: GPUBuffer;
  readonly execution: ViewGeometryExecution;
}

interface CommittedOcclusionState {
  hasRendered: boolean;
  lastAnchorX_m: number;
  lastCameraY_m: number;
  lastAnchorZ_m: number;
  lastSceneRevision: number;
  lastInstanceRevision: number;
  lastGeometryEpoch: string;
  lastStreamingRevision: number;
  anchor: PrecipitationOcclusionAnchor;
}

interface OcclusionGpuResources {
  readonly depthTexture: GPUTexture;
  readonly depthView: GPUTextureView;
  readonly packedDepthBuffer: GPUBuffer;
  readonly clipmapHistoryA: GPUBuffer;
  readonly clipmapHistoryB: GPUBuffer;
  readonly clipmapUniformBuffer: GPUBuffer;
  readonly surfaceWeatherBuffer: GPUBuffer;
  readonly viewUniformBuffer: GPUBuffer;
  readonly indirectArgsBuffer: GPUBuffer;
  readonly handles: ResourceHandle[];
  readonly bytes: number;
}

interface SharedPipelines {
  readonly prepareLayout: GPUBindGroupLayout;
  readonly depthLayout: GPUBindGroupLayout;
  readonly packLayout: GPUBindGroupLayout;
  readonly clipmapLayout: GPUBindGroupLayout;
  readonly preparePipeline: PreparedComputePipeline;
  readonly depthPipeline: PreparedRenderPipeline;
  readonly packPipeline: PreparedComputePipeline;
  readonly clipmapPipeline: PreparedComputePipeline;
}

const pipelineCache = new WeakMap<GPUDevice, Map<number, SharedPipelines>>();

function obtainPipelines(device: GPUDevice, bankCount = activeGeometryBankCount(device)): SharedPipelines {
  let byBank = pipelineCache.get(device);
  if (!byBank) {
    byBank = new Map();
    pipelineCache.set(device, byBank);
  }
  const cached = byBank.get(bankCount);
  if (cached) {
    return cached;
  }

  const prepareLayout = device.createBindGroupLayout({
    label: "PrecipitationOcclusion/PrepareIndirect layout",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "uniform", minBindingSize: PRECIPITATION_OCCLUSION_VIEW_UNIFORM_BYTES },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "read-only-storage" },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage" },
      },
    ],
  });

  const depthEntries: GPUBindGroupLayoutEntry[] = [
    {
      binding: 0,
      visibility: GPUShaderStage.VERTEX,
      buffer: { type: "uniform", minBindingSize: PRECIPITATION_OCCLUSION_VIEW_UNIFORM_BYTES },
    },
    {
      binding: 1,
      visibility: GPUShaderStage.VERTEX,
      buffer: { type: "read-only-storage" },
    },
    {
      binding: 2,
      visibility: GPUShaderStage.VERTEX,
      buffer: { type: "read-only-storage" },
    },
    {
      binding: 3,
      visibility: GPUShaderStage.VERTEX,
      buffer: { type: "read-only-storage" },
    },
  ];
  for (let bank = 0; bank < bankCount; bank++) {
    depthEntries.push({
      binding: 4 + bank,
      visibility: GPUShaderStage.VERTEX,
      buffer: { type: "read-only-storage" },
    });
  }
  const depthLayout = device.createBindGroupLayout({
    label: "PrecipitationOcclusion/Depth layout",
    entries: depthEntries,
  });

  const prepareModule = device.createShaderModule({
    label: "PrecipitationOcclusion/PrepareIndirect",
    code: PRECIPITATION_OCCLUSION_PREPARE_INDIRECT_WGSL,
  });
  const preparePipeline = new PreparedComputePipeline(device, {
    label: "PrecipitationOcclusion/PrepareIndirect",
    layout: device.createPipelineLayout({ bindGroupLayouts: [prepareLayout] }),
    compute: { module: prepareModule, entryPoint: "main" },
  });

  const depthModule = device.createShaderModule({
    label: "PrecipitationOcclusion/DepthVertex",
    code: precipitationOcclusionDepthWgsl(bankCount),
  });
  const depthPipeline = new PreparedRenderPipeline(device, {
    label: "PrecipitationOcclusion/DepthOnly",
    layout: device.createPipelineLayout({ bindGroupLayouts: [depthLayout] }),
    vertex: { module: depthModule, entryPoint: "main" },
    primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "none" },
    depthStencil: {
      format: "depth32float",
      depthWriteEnabled: true,
      depthCompare: "greater",
    },
  });

  const packLayout = device.createBindGroupLayout({
    label: "PrecipitationOcclusion/Pack layout",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "depth", viewDimension: "2d" },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage" },
      },
    ],
  });

  const packModule = device.createShaderModule({
    label: "PrecipitationOcclusion/Pack",
    code: PRECIPITATION_OCCLUSION_PACK_WGSL,
  });
  const packPipeline = new PreparedComputePipeline(device, {
    label: "PrecipitationOcclusion/Pack",
    layout: device.createPipelineLayout({ bindGroupLayouts: [packLayout] }),
    compute: { module: packModule, entryPoint: "main" },
  });

  const clipmapLayout = device.createBindGroupLayout({
    label: "WorldWeatherClipmap/Update layout",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "uniform", minBindingSize: WORLD_WEATHER_CLIPMAP_UNIFORM_BYTES },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "depth", viewDimension: "2d" },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "read-only-storage" },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage" },
      },
      {
        binding: 4,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage" },
      },
    ],
  });
  const clipmapModule = device.createShaderModule({
    label: "WorldWeatherClipmap/Update",
    code: WORLD_WEATHER_CLIPMAP_UPDATE_WGSL,
  });
  const clipmapPipeline = new PreparedComputePipeline(device, {
    label: "WorldWeatherClipmap/Update",
    layout: device.createPipelineLayout({ bindGroupLayouts: [clipmapLayout] }),
    compute: { module: clipmapModule, entryPoint: "main" },
  });

  const created: SharedPipelines = {
    prepareLayout,
    depthLayout,
    packLayout,
    clipmapLayout,
    preparePipeline,
    depthPipeline,
    packPipeline,
    clipmapPipeline,
  };
  byBank.set(bankCount, created);
  return created;
}

export class PrecipitationOcclusionPass {
  private readonly device: GPUDevice;
  private readonly surfaceWeatherScratch = new Float32Array(SURFACE_WEATHER_UNIFORM_BYTES / 4);
  private readonly clipmapUniformScratch = new Float32Array(WORLD_WEATHER_CLIPMAP_UNIFORM_BYTES / 4);
  private readonly viewUniformScratch = new ArrayBuffer(PRECIPITATION_OCCLUSION_VIEW_UNIFORM_BYTES);
  private clipmapPing = 0;
  private clipmapHasHistory = false;
  private prevClipmapAnchorX_m = 0;
  private prevClipmapAnchorZ_m = 0;
  private prevTargetWetness = -1;
  private prevTargetPuddle = -1;
  private prevTargetSnow = -1;
  private readonly viewUniformF32 = new Float32Array(this.viewUniformScratch);
  private readonly viewUniformU32 = new Uint32Array(this.viewUniformScratch);

  private pipelines: SharedPipelines | null = null;
  private gpuResources: OcclusionGpuResources | null = null;
  private executionRecord: OcclusionExecutionRecord | null = null;
  private committed: CommittedOcclusionState | null = null;
  private stagedCommit: CommittedOcclusionState | null = null;
  private totalRedraws = 0;
  private lastEncodedRedraw = false;
  private generation = 0;
  private destroyed = false;

  constructor(private readonly graphics: GraphicsContext) {
    this.device = graphics.device!;
  }

  get allocatedBytes(): number {
    return this.gpuResources?.bytes ?? 0;
  }

  get depthTexture(): GPUTexture | null {
    return this.gpuResources?.depthTexture ?? null;
  }

  get depthView(): GPUTextureView | null {
    return this.gpuResources?.depthView ?? null;
  }

  get packedDepthBuffer(): GPUBuffer | null {
    return this.gpuResources?.packedDepthBuffer ?? null;
  }

  get surfaceWeatherBuffer(): GPUBuffer | null {
    return this.gpuResources?.surfaceWeatherBuffer ?? null;
  }

  get redrawCount(): number {
    return this.totalRedraws;
  }

  get didRedrawLastFrame(): boolean {
    return this.lastEncodedRedraw;
  }

  async preparePipelines(
    runtime?: Readonly<{ hierarchyMaxDepth?: number; banks?: number }>
  ): Promise<void> {
    if (this.destroyed) {
      return;
    }
    this.pipelines = obtainPipelines(this.device);
    await Promise.all([
      ViewGeometryExecution.preparePipelines(this.graphics, runtime?.banks, {
        includeDeepFallback: (runtime?.hierarchyMaxDepth ?? 0) > 12
      }),
      this.pipelines.preparePipeline.prepare(),
      this.pipelines.depthPipeline.prepare(),
      this.pipelines.packPipeline.prepare(),
      this.pipelines.clipmapPipeline.prepare(),
    ]);
  }

  stage(
    command: GPUCommandContext,
    input: PrecipitationOcclusionStageInput
  ): PrecipitationOcclusionFrame | null {
    if (this.destroyed || !input.active) {
      this.stagedCommit = null;
      this.lastEncodedRedraw = false;
      return null;
    }

    const resources = this.ensureResources();
    const metersPerWorld = Math.max(1e-4, input.worldToUnit * 1000.0);
    const camPosM: readonly [number, number, number] = [
      input.cameraPositionWorld[0] * metersPerWorld,
      input.cameraPositionWorld[1] * metersPerWorld,
      input.cameraPositionWorld[2] * metersPerWorld,
    ];

    const hasGeometry =
      input.runtime !== null &&
      input.sceneBindings !== null &&
      input.mainExecution !== null &&
      input.cameraBuffer !== null &&
      input.runtime.virtualGeometry !== null &&
      input.runtime.nativeMaterials !== null &&
      input.runtime.instanceCount > 0;

    const geometryEpoch = hasGeometry
      ? `${input.runtime!.handle}/${input.runtime!.virtualGeometry!.bindingEpoch}/${input.runtime!.nativeMaterials!.identity}`
      : "none";

    const needsRedraw = shouldRedrawPrecipitationOcclusion({
      hasRendered: this.committed?.hasRendered ?? false,
      cameraPosM: camPosM,
      lastAnchorX_m: this.committed?.lastAnchorX_m ?? 0,
      lastCameraY_m: this.committed?.lastCameraY_m ?? 0,
      lastAnchorZ_m: this.committed?.lastAnchorZ_m ?? 0,
      sceneRevision: input.sceneRevision,
      lastSceneRevision: this.committed?.lastSceneRevision ?? -1,
      instanceRevision: input.instanceRevision,
      lastInstanceRevision: this.committed?.lastInstanceRevision ?? -1,
      geometryEpoch,
      lastGeometryEpoch: this.committed?.lastGeometryEpoch ?? "",
      streamingRevision: input.streamingRevision,
      lastStreamingRevision: this.committed?.lastStreamingRevision ?? -1,
    });

    const anchor =
      needsRedraw || this.committed === null
        ? computePrecipitationOcclusionAnchor(input.cameraPositionWorld, input.worldToUnit)
        : this.committed.anchor;

    if (needsRedraw && hasGeometry) {
      this.ensureExecution(
        command,
        input.runtime!,
        input.sceneBindings!,
        input.mainExecution!,
        input.cameraBuffer!
      );
    }

    const clipmapCoatEnabled = !input.revertClipmapCoat;
    packSurfaceWeatherUniform(
      {
        wetness: input.wetness,
        puddleLevel: input.puddleLevel,
        snowAccumulation: input.snowAccumulation,
        rainIntensity: input.rainIntensity,
        anchorX_m: anchor.anchorX_m,
        anchorTopY_m: anchor.anchorTopY_m,
        anchorZ_m: anchor.anchorZ_m,
        horizontalSpanM: anchor.horizontalSpanM,
        verticalSpanM: anchor.verticalSpanM,
        timeSeconds: input.timeSeconds,
        occlusionEnabled: hasGeometry,
        clipmapCoatEnabled,
        snowSlopeThreshold: input.snowSlopeThreshold,
        puddleScale: input.puddleScale,
        rippleIntensity: input.rippleIntensity,
        porosityDefault: input.porosityDefault,
        sparkleIntensity: input.sparkleIntensity,
      },
      this.surfaceWeatherScratch
    );

    const macroJump =
      !this.clipmapHasHistory ||
      Math.abs(input.wetness - this.prevTargetWetness) > 0.12 ||
      Math.abs(input.puddleLevel - this.prevTargetPuddle) > 0.12 ||
      Math.abs(input.snowAccumulation - this.prevTargetSnow) > 0.12;
    const cu = this.clipmapUniformScratch;
    cu[0] = anchor.anchorX_m;
    cu[1] = anchor.anchorZ_m;
    cu[2] = 1.0 / Math.max(1.0, anchor.horizontalSpanM);
    cu[3] = Number.isFinite(input.deltaSeconds) && input.deltaSeconds! > 0 ? input.deltaSeconds! : 1 / 60;
    cu[4] = this.clipmapHasHistory ? this.prevClipmapAnchorX_m : anchor.anchorX_m;
    cu[5] = this.clipmapHasHistory ? this.prevClipmapAnchorZ_m : anchor.anchorZ_m;
    cu[6] = this.clipmapHasHistory ? 1.0 : 0.0;
    cu[7] = macroJump ? 1.0 : 0.0;
    cu[8] = input.wetness;
    cu[9] = input.puddleLevel;
    cu[10] = input.snowAccumulation;
    cu[11] = input.rainIntensity;
    cu[12] = input.puddleScale ?? 1.0 / 7.5;
    cu[13] = anchor.anchorTopY_m;
    cu[14] = anchor.verticalSpanM;
    cu[15] = hasGeometry ? 1.0 : 0.0;
    this.prevTargetWetness = input.wetness;
    this.prevTargetPuddle = input.puddleLevel;
    this.prevTargetSnow = input.snowAccumulation;

    if (needsRedraw) {
      this.stagedCommit = {
        hasRendered: true,
        lastAnchorX_m: anchor.anchorX_m,
        lastCameraY_m: camPosM[1],
        lastAnchorZ_m: anchor.anchorZ_m,
        lastSceneRevision: input.sceneRevision,
        lastInstanceRevision: input.instanceRevision,
        lastGeometryEpoch: geometryEpoch,
        lastStreamingRevision: input.streamingRevision,
        anchor,
      };
    } else {
      this.stagedCommit = null;
    }

    const qWet = Math.min(255, Math.max(0, Math.round(input.wetness * 16)));
    const qPuddle = Math.min(255, Math.max(0, Math.round(input.puddleLevel * 16)));
    const qSnow = Math.min(255, Math.max(0, Math.round(input.snowAccumulation * 16)));
    const surfaceStateKey = qWet | (qPuddle << 8) | (qSnow << 16);

    return {
      active: true,
      needsRedraw,
      clipmapCoatEnabled,
      hasGeometry,
      anchor,
      depthTexture: resources.depthTexture,
      depthView: resources.depthView,
      packedDepthBuffer: resources.packedDepthBuffer,
      surfaceWeatherBuffer: resources.surfaceWeatherBuffer,
      bytes: resources.bytes,
      redrawCount: this.totalRedraws,
      mainExecution: input.mainExecution,
      runtime: input.runtime,
      demandFrameIndex: input.demandFrameIndex ?? 1,
      surfaceStateKey,
    };
  }

  encode(command: GPUCommandContext, frame: PrecipitationOcclusionFrame): void {
    const resources = this.gpuResources;
    if (this.destroyed || resources === null || !frame.active) {
      this.lastEncodedRedraw = false;
      return;
    }

    // Always upload fresh 64 B SurfaceWeatherUniform (time / wetness / anchor).
    command.writeBuffer(
      resources.surfaceWeatherBuffer,
      0,
      this.surfaceWeatherScratch.buffer,
      0,
      SURFACE_WEATHER_UNIFORM_BYTES
    );

    const pipelines = this.pipelines ?? obtainPipelines(this.device);
    const encodeClipmapUpdate = (): void => {
      if (!frame.clipmapCoatEnabled || !pipelines.clipmapPipeline.isPrepared) {
        return;
      }
      command.writeBuffer(
        resources.clipmapUniformBuffer,
        0,
        this.clipmapUniformScratch.buffer,
        0,
        WORLD_WEATHER_CLIPMAP_UNIFORM_BYTES
      );
      const prevBuf = this.clipmapPing === 0 ? resources.clipmapHistoryA : resources.clipmapHistoryB;
      const nextBuf = this.clipmapPing === 0 ? resources.clipmapHistoryB : resources.clipmapHistoryA;
      const clipGroup = this.device.createBindGroup({
        label: "WorldWeatherClipmap/Update group",
        layout: pipelines.clipmapLayout,
        entries: [
          { binding: 0, resource: { buffer: resources.clipmapUniformBuffer } },
          { binding: 1, resource: frame.depthView },
          { binding: 2, resource: { buffer: prevBuf } },
          { binding: 3, resource: { buffer: nextBuf } },
          { binding: 4, resource: { buffer: resources.packedDepthBuffer } },
        ],
      });
      const clipPass = beginNativeComputePass(command, 350, {
        label: "WorldWeatherClipmap/update",
      });
      clipPass.setPipeline(pipelines.clipmapPipeline.requirePrepared());
      clipPass.setBindGroup(0, clipGroup);
      clipPass.dispatchWorkgroups(
        Math.ceil(PRECIPITATION_OCCLUSION_SIZE / 8),
        Math.ceil(PRECIPITATION_OCCLUSION_SIZE / 8),
        1
      );
      clipPass.end();
      this.clipmapPing ^= 1;
      this.clipmapHasHistory = true;
      this.prevClipmapAnchorX_m = frame.anchor.anchorX_m;
      this.prevClipmapAnchorZ_m = frame.anchor.anchorZ_m;
    };

    if (!frame.needsRedraw) {
      encodeClipmapUpdate();
      this.lastEncodedRedraw = false;
      return;
    }

    const preparePipe = pipelines.preparePipeline.requirePrepared();
    const depthPipe = pipelines.depthPipeline.requirePrepared();
    const packPipe = pipelines.packPipeline.requirePrepared();

    const encodePackPass = (): void => {
      const packGroup = this.device.createBindGroup({
        label: "PrecipitationOcclusion/Pack group",
        layout: pipelines.packLayout,
        entries: [
          { binding: 0, resource: frame.depthView },
          { binding: 1, resource: { buffer: resources.packedDepthBuffer } },
        ],
      });
      const packPass = beginNativeComputePass(command, 337, {
        label: "Precipitation/OcclusionPack",
      });
      packPass.setPipeline(packPipe);
      packPass.setBindGroup(0, packGroup);
      packPass.dispatchWorkgroups(
        Math.ceil(PRECIPITATION_OCCLUSION_SIZE / 2 / 8),
        Math.ceil(PRECIPITATION_OCCLUSION_SIZE / 8),
        1
      );
      packPass.end();
      encodeClipmapUpdate();
    };

    if (!frame.hasGeometry || this.executionRecord === null || frame.mainExecution === null || frame.runtime === null) {
      const clearPass = beginNativeRenderPass(command, 337, {
        label: "Precipitation/OcclusionClearEmpty",
        colorAttachments: [],
        depthStencilAttachment: {
          view: frame.depthView,
          depthLoadOp: "clear",
          depthStoreOp: "store",
          depthClearValue: 0.0,
        },
      });
      clearPass.end();
      encodePackPass();
      this.lastEncodedRedraw = true;
      return;
    }

    const execution = this.executionRecord.execution;
    const product = frame.runtime.virtualGeometry!;
    const sharedGen = frame.mainExecution.currentGeneration;
    const generation = sharedGen >= 1 && sharedGen < 0xffffffff ? sharedGen : ++this.generation;

    this.viewUniformF32.set(frame.anchor.clipFromWorld, 0);
    this.viewUniformU32[16] = execution.capacity.refs >>> 0;
    this.viewUniformU32[17] = PRECIPITATION_OCCLUSION_MAX_CLUSTER_VERTICES;
    this.viewUniformU32[18] = 0;
    this.viewUniformU32[19] = 0;
    command.writeBuffer(
      resources.viewUniformBuffer,
      0,
      this.viewUniformScratch,
      0,
      PRECIPITATION_OCCLUSION_VIEW_UNIFORM_BYTES
    );

    execution.begin(command, {
      hierarchyView: frame.anchor.hierarchyView,
      viewportWidth: PRECIPITATION_OCCLUSION_SIZE,
      sse: 2.0,
      generation,
      feedbackFrame: frame.demandFrameIndex,
      previousHzb: null,
      requiredFlags: 0,
      excludedFlags: GPU_INSTANCE_FLAGS.Transparent,
      demandFlags: GEOMETRY_PAGE_DEMAND_MAX_PRIORITY,
      coneEnabled: false,
    });

    const prepareGroup = this.device.createBindGroup({
      label: "PrecipitationOcclusion/PrepareIndirect group",
      layout: pipelines.prepareLayout,
      entries: [
        { binding: 0, resource: { buffer: resources.viewUniformBuffer } },
        { binding: 1, resource: { buffer: execution.refs } },
        { binding: 2, resource: { buffer: resources.indirectArgsBuffer } },
      ],
    });

    const depthEntries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: resources.viewUniformBuffer } },
      { binding: 1, resource: { buffer: execution.refs } },
      { binding: 2, resource: { buffer: execution.resident } },
      { binding: 3, resource: { buffer: execution.instances } },
    ];
    for (let bank = 0; bank < product.banks.length; bank++) {
      depthEntries.push({ binding: 4 + bank, resource: { buffer: product.banks[bank]! } });
    }
    const depthGroup = this.device.createBindGroup({
      label: "PrecipitationOcclusion/Depth group",
      layout: pipelines.depthLayout,
      entries: depthEntries,
    });

    let drewBatch = false;
    execution.selectBatches(command, (first) => {
      drewBatch = true;
      const prepPass = beginNativeComputePass(command, 337, {
        label: "Precipitation/OcclusionIndirect",
      });
      prepPass.setPipeline(preparePipe);
      prepPass.setBindGroup(0, prepareGroup);
      prepPass.dispatchWorkgroups(1, 1, 1);
      prepPass.end();

      const depthPass = beginNativeRenderPass(command, 337, {
        label: "Precipitation/OcclusionDepth",
        colorAttachments: [],
        depthStencilAttachment: {
          view: frame.depthView,
          depthLoadOp: first ? "clear" : "load",
          depthStoreOp: "store",
          depthClearValue: 0.0,
        },
      });
      depthPass.setPipeline(depthPipe);
      depthPass.setBindGroup(0, depthGroup);
      depthPass.drawIndirect(resources.indirectArgsBuffer, 0);
      depthPass.end();
    });

    if (!drewBatch) {
      const clearPass = beginNativeRenderPass(command, 337, {
        label: "Precipitation/OcclusionClearFallback",
        colorAttachments: [],
        depthStencilAttachment: {
          view: frame.depthView,
          depthLoadOp: "clear",
          depthStoreOp: "store",
          depthClearValue: 0.0,
        },
      });
      clearPass.end();
    }

    encodePackPass();
    this.lastEncodedRedraw = true;
  }

  commit(): void {
    if (this.stagedCommit !== null) {
      this.committed = this.stagedCommit;
      this.stagedCommit = null;
      this.totalRedraws++;
    }
  }

  abort(): void {
    this.stagedCommit = null;
    this.lastEncodedRedraw = false;
  }

  invalidate(): void {
    if (this.committed !== null) {
      this.committed.hasRendered = false;
    }
    this.stagedCommit = null;
    this.clipmapHasHistory = false;
  }

  /** Strict Anchor A5: retires all occlusion depth & traversal GPU resources to 0 B when disabled. */
  release(fence: Promise<void>): void {
    const oldResources = this.gpuResources;
    const oldExecution = this.executionRecord;
    this.gpuResources = null;
    this.executionRecord = null;
    this.committed = null;
    this.stagedCommit = null;
    this.lastEncodedRedraw = false;
    this.clipmapHasHistory = false;
    this.clipmapPing = 0;

    if (oldResources === null && oldExecution === null) {
      return;
    }
    const dispose = (): void => {
      if (oldExecution !== null) {
        oldExecution.execution.destroy();
      }
      if (oldResources !== null) {
        this.destroyResources(oldResources);
      }
    };
    void fence.then(dispose, dispose);
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    if (this.executionRecord !== null) {
      this.executionRecord.execution.destroy();
      this.executionRecord = null;
    }
    if (this.gpuResources !== null) {
      this.destroyResources(this.gpuResources);
      this.gpuResources = null;
    }
    this.committed = null;
    this.stagedCommit = null;
  }

  private ensureResources(): OcclusionGpuResources {
    if (this.gpuResources !== null) {
      return this.gpuResources;
    }
    const depthTexture = this.device.createTexture({
      label: "Precipitation/OcclusionDepth 512x512",
      size: [PRECIPITATION_OCCLUSION_SIZE, PRECIPITATION_OCCLUSION_SIZE, 1],
      format: "depth32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const depthView = depthTexture.createView({ dimension: "2d" });
    const packedDepthBuffer = this.device.createBuffer({
      label: "Precipitation/OcclusionAndWorldWeatherClipmap 512x512",
      size: PRECIPITATION_WEATHER_PACKED_TOTAL_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const clipmapHistoryA = this.device.createBuffer({
      label: "WorldWeatherClipmap/HistoryA 512x512",
      size: WORLD_WEATHER_CLIPMAP_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const clipmapHistoryB = this.device.createBuffer({
      label: "WorldWeatherClipmap/HistoryB 512x512",
      size: WORLD_WEATHER_CLIPMAP_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const clipmapUniformBuffer = this.device.createBuffer({
      label: "WorldWeatherClipmap/Uniform 64B",
      size: WORLD_WEATHER_CLIPMAP_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const surfaceWeatherBuffer = this.device.createBuffer({
      label: "SurfaceWeather/Uniform 64B",
      size: SURFACE_WEATHER_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    const viewUniformBuffer = this.device.createBuffer({
      label: "PrecipitationOcclusion/ViewUniform",
      size: PRECIPITATION_OCCLUSION_VIEW_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const indirectArgsBuffer = this.device.createBuffer({
      label: "PrecipitationOcclusion/IndirectArgs",
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
    });

    const depthBytes = estimateTextureBytes({
      width: PRECIPITATION_OCCLUSION_SIZE,
      height: PRECIPITATION_OCCLUSION_SIZE,
      format: "depth32float",
    });
    const totalBytes =
      depthBytes +
      PRECIPITATION_WEATHER_PACKED_TOTAL_BYTES +
      WORLD_WEATHER_CLIPMAP_BYTES * 2 +
      WORLD_WEATHER_CLIPMAP_UNIFORM_BYTES +
      SURFACE_WEATHER_UNIFORM_BYTES +
      PRECIPITATION_OCCLUSION_VIEW_UNIFORM_BYTES +
      16;

    const handles: ResourceHandle[] = [
      this.graphics.resource_accounting.created(
        {
          owner: "PrecipitationOcclusion/depth",
          kind: "texture",
          category: "work-cache",
          bytes: depthBytes,
          label: depthTexture.label,
        },
        depthTexture
      ),
      this.graphics.resource_accounting.created(
        {
          owner: "PrecipitationOcclusion/packedDepth",
          kind: "buffer",
          category: "work-cache",
          bytes: PRECIPITATION_WEATHER_PACKED_TOTAL_BYTES,
          label: packedDepthBuffer.label,
        },
        packedDepthBuffer
      ),
      this.graphics.resource_accounting.created(
        {
          owner: "WorldWeatherClipmap/historyA",
          kind: "buffer",
          category: "work-cache",
          bytes: WORLD_WEATHER_CLIPMAP_BYTES,
          label: clipmapHistoryA.label,
        },
        clipmapHistoryA
      ),
      this.graphics.resource_accounting.created(
        {
          owner: "WorldWeatherClipmap/historyB",
          kind: "buffer",
          category: "work-cache",
          bytes: WORLD_WEATHER_CLIPMAP_BYTES,
          label: clipmapHistoryB.label,
        },
        clipmapHistoryB
      ),
      this.graphics.resource_accounting.created(
        {
          owner: "WorldWeatherClipmap/uniform",
          kind: "buffer",
          category: "work-cache",
          bytes: WORLD_WEATHER_CLIPMAP_UNIFORM_BYTES,
          label: clipmapUniformBuffer.label,
        },
        clipmapUniformBuffer
      ),
      this.graphics.resource_accounting.created(
        {
          owner: "PrecipitationOcclusion/surfaceWeather",
          kind: "buffer",
          category: "work-cache",
          bytes: SURFACE_WEATHER_UNIFORM_BYTES,
          label: surfaceWeatherBuffer.label,
        },
        surfaceWeatherBuffer
      ),
      this.graphics.resource_accounting.created(
        {
          owner: "PrecipitationOcclusion/viewUniform",
          kind: "buffer",
          category: "work-cache",
          bytes: PRECIPITATION_OCCLUSION_VIEW_UNIFORM_BYTES,
          label: viewUniformBuffer.label,
        },
        viewUniformBuffer
      ),
      this.graphics.resource_accounting.created(
        {
          owner: "PrecipitationOcclusion/indirectArgs",
          kind: "buffer",
          category: "work-cache",
          bytes: 16,
          label: indirectArgsBuffer.label,
        },
        indirectArgsBuffer
      ),
    ];

    this.gpuResources = {
      depthTexture,
      depthView,
      packedDepthBuffer,
      clipmapHistoryA,
      clipmapHistoryB,
      clipmapUniformBuffer,
      surfaceWeatherBuffer,
      viewUniformBuffer,
      indirectArgsBuffer,
      handles,
      bytes: totalBytes,
    };
    return this.gpuResources;
  }

  private ensureExecution(
    command: GPUCommandContext,
    runtime: GpuRenderWorldRuntime,
    sceneBindings: GpuSceneBindings,
    mainExecution: ViewGeometryExecution,
    cameraBuffer: GPUBuffer
  ): void {
    const productEpoch = runtime.virtualGeometry!.bindingEpoch;
    const publication = runtime.nativeMaterials!.publication;
    const existing = this.executionRecord;
    if (
      existing !== null &&
      existing.runtimeHandle === runtime.instanceHandle &&
      existing.sceneBuffer === sceneBindings.instances &&
      existing.productEpoch === productEpoch &&
      existing.materialPublication === publication &&
      existing.mainInstances === mainExecution.instances &&
      existing.cameraBuffer === cameraBuffer
    ) {
      return;
    }

    const next = new ViewGeometryExecution(
      this.graphics,
      runtime,
      sceneBindings,
      cameraBuffer,
      4 * 1024 * 1024,
      false,
      existing?.execution,
      "opaque",
      mainExecution.instances,undefined,undefined,mainExecution.globalWindOwner
    );

    this.executionRecord = {
      runtimeHandle: runtime.instanceHandle,
      sceneBuffer: sceneBindings.instances,
      productEpoch,
      materialPublication: publication,
      mainInstances: mainExecution.instances,
      cameraBuffer,
      execution: next,
    };

    if (existing !== null) {
      command.destroyAfterGpuDone({ destroy: () => existing.execution.destroy() });
    }
  }

  private destroyResources(resources: OcclusionGpuResources): void {
    resources.depthTexture.destroy();
    resources.packedDepthBuffer.destroy();
    resources.clipmapHistoryA.destroy();
    resources.clipmapHistoryB.destroy();
    resources.clipmapUniformBuffer.destroy();
    resources.surfaceWeatherBuffer.destroy();
    resources.viewUniformBuffer.destroy();
    resources.indirectArgsBuffer.destroy();
    for (const handle of resources.handles) {
      this.graphics.resource_accounting.destroyed(handle);
    }
  }
}

export { PRECIPITATION_OCCLUSION_BYTES };

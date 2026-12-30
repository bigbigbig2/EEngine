/**
 * End-to-end GPU owner for Local Light Virtual Shadow Maps (Scheme A):
 *   0. Lazy ViewGeometryExecution over the active local lights' union world AABB
 *   1. Clear per-frame request/dirty scratch + invalidate stale physical slots
 *   2. Receiver-driven demand marking (VSM_LOCAL_DEMAND_WGSL)
 *   3. Cache-hit touch + LRU physical slot allocation & dirty emission (VSM_LOCAL_ALLOCATE_WGSL)
 *   4. Indirect per-dirty-page depth clear on shared VsmResources.atlasDepth
 *   5. Indirect Mesh + VG cluster culling & binning (VSM_LOCAL_CULL_WGSL)
 *   6. Indirect perspective page rasterization into VsmResources.atlasDepth (vsmLocalRasterWgsl)
 *   7. Publication of lightHeaders + faceProjections + 4-byte descriptors into FinalPixel lighting_directory
 */
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { beginNativeComputePass, beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GeometryHierarchyView } from "../../geometry/GeometryHierarchy.js";
import type { FinalPixelLightingDirectoryPlan } from "../../gpu/FinalPixelAbi.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import {
  GEOMETRY_PAGE_DEMAND_FLAG_SHADOW,
  GEOMETRY_PAGE_DEMAND_MAX_PRIORITY,
} from "../../gpu/GeometryPageDemandAbiV1.js";
import {
  LOCAL_VSM_CONSTANTS_BYTES,
  LOCAL_VSM_FACE_PROJ_BYTES,
  LOCAL_VSM_FACE_PROJ_WORDS,
  LOCAL_VSM_FACE_STRIDE,
  LOCAL_VSM_LIGHT_HEADER_BYTES,
  LOCAL_VSM_LIGHT_HEADER_WORDS,
  LOCAL_VSM_MAX_FACES,
  localVsmCompositeSlotQuota,
} from "../../gpu/GpuLocalVsmAbi.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline, PreparedRenderPipeline } from "../../gpu/PreparedPipeline.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import type { GpuSceneBindings } from "../../gpu/GpuScene.js";
import { VSM_LOCAL_ALLOCATE_WGSL } from "../../shaders/vsm/vsm_local_allocate.js";
import { VSM_LOCAL_DEMAND_WGSL, vsmLocalDemandWgsl } from "../../shaders/vsm/vsm_local_demand.js";
import { detectWebGpuGeometryCapabilities } from "../../shaders/subgroup_primitives.js";
import {
  LOCAL_VSM_DYN_BACK_OFFSET,
  LOCAL_VSM_DYN_MASKED_OFFSET,
  LOCAL_VSM_DYN_NONE_OFFSET,
  LOCAL_VSM_HALF_DRAW_ITEMS,
  LOCAL_VSM_MASKED_OFFSET,
  VSM_LOCAL_CLEAR_WGSL,
  VSM_LOCAL_COPY_STATIC_WGSL,
  VSM_LOCAL_CULL_WGSL,
  VSM_LOCAL_FLUSH_SCRATCH_WGSL,
  vsmLocalMaskedRasterWgsl,
  vsmLocalRasterWgsl,
} from "../../shaders/vsm/vsm_local_raster.js";
import { activeGeometryBankCount } from "../../gpu/GeometryProductBytePool.js";
import { ViewGeometryExecution } from "../ViewGeometryExecution.js";
import { nativeWinnerGeometry } from "../ResidentWinnerGeometry.js";
import type { LocalVsmFramePlan } from "./LocalVsmDirector.js";
import { LocalVsmResources } from "./LocalVsmResources.js";
import type { VsmResources } from "./VsmResources.js";

const SCOPE_LOCAL_VSM_DEMAND = 341;
const SCOPE_LOCAL_VSM_ALLOCATE = 342;
const SCOPE_LOCAL_VSM_RASTER = 343;
export interface LocalVsmEncodeInputs {
  readonly plan: LocalVsmFramePlan;
  readonly vsmResources: VsmResources;
  readonly runtime: GpuRenderWorldRuntime;
  readonly scene: GpuSceneBindings;
  readonly mainExecution: ViewGeometryExecution;
  readonly cameraBuffer: GPUBuffer;
  readonly depthTexture: GPUTexture;
  readonly width: number;
  readonly height: number;
  readonly inverseViewProjection: ArrayLike<number>;
  readonly cameraPosition: readonly [number, number, number];
  readonly tanHalfFovY: number;
  readonly viewMatrix?: ArrayLike<number>;
  readonly projectionMatrix?: ArrayLike<number>;
  readonly hasMovingInstances?: boolean;
  readonly streamingContentRevision?: number;
  readonly dirtyPageBudget?: number;
  readonly demandFrameIndex?: number;
  /** Main-view VG SSE threshold so LocalVSM never rasterizes a finer LOD than NativeSurface. */
  readonly sseThreshold?: number;
  readonly lightingDirectory?: Readonly<{
    buffer: GPUBuffer;
    plan: FinalPixelLightingDirectoryPlan;
  }>;
}

function localUnionHierarchyView(
  min: readonly [number, number, number],
  max: readonly [number, number, number],
  cameraPosition: readonly [number, number, number],
  viewportHeight: number,
  tanHalfFovY: number
): GeometryHierarchyView {
  const pad = 1.0;
  const minX = min[0] - pad;
  const minY = min[1] - pad;
  const minZ = min[2] - pad;
  const maxX = max[0] + pad;
  const maxY = max[1] + pad;
  const maxZ = max[2] + pad;
  // Camera-perspective SSE LOD with union-AABB frustum planes:
  // vsm_local_demand.ts selects Local VSM page mip from camera world-pixel size (2 * dist * tanHalfFovY / height).
  // An orthographic union-AABB view scales error by (maxY - minY) / 1024 (e.g. 302 m / 1024 = 29.5 cm/px for an
  // unbounded glTF point light with distance === 0), collapsing nearby VG shadow casters to coarse root polyhedra.
  // Camera-perspective SSE refines nearby shadow casters to 1-px silhouette fidelity while keeping distant casters
  // coarse, and the 6 union-AABB planes retain off-screen casters whose shadows fall into the camera frustum.
  const fovY = Math.min(Math.PI - 0.05, Math.max(0.05, 2.0 * Math.atan(Math.max(0.05, tanHalfFovY))));
  return {
    kind: "perspective",
    cameraPosition,
    verticalFovRadians: fovY,
    viewportHeight: Math.max(1, viewportHeight),
    nearPlane: 0.1,
    frustumPlanes: [
      [1, 0, 0, -minX],
      [-1, 0, 0, maxX],
      [0, 1, 0, -minY],
      [0, -1, 0, maxY],
      [0, 0, 1, -minZ],
      [0, 0, -1, maxZ],
    ],
  };
}

export class LocalVsmPass {
  readonly resources: LocalVsmResources;
  private readonly device: GPUDevice;
  private readonly clipDistances: boolean;
  private readonly constantsScratch = new ArrayBuffer(LOCAL_VSM_CONSTANTS_BYTES);
  private readonly constantsF32 = new Float32Array(this.constantsScratch);
  private readonly constantsU32 = new Uint32Array(this.constantsScratch);

  private demandPipeline?: PreparedComputePipeline;
  private subgroupDemandPipeline?:PreparedComputePipeline;
  /** Internal exact work-organization candidate, disabled unless qualified and measured. */
  public subgroupDemandEnabled=true;
  private usedSubgroupDemand=false;
  private demandWords=0;
  get lastUsedSubgroupDemand(){return this.usedSubgroupDemand;}
  get lastDemandWordCount(){return this.demandWords;}
  async prepareSubgroupDemand():Promise<boolean>{
    if(this.destroyed)throw new Error("LocalVsmPass is destroyed");
    const caps=detectWebGpuGeometryCapabilities(this.device);
    if(!caps.subgroups)return false;
    if(!this.subgroupDemandPipeline){
      const module=this.device.createShaderModule({label:"LocalVSM/demand-subgroups",code:vsmLocalDemandWgsl(caps)});
      this.subgroupDemandPipeline=new PreparedComputePipeline(this.device,{label:"LocalVSM/demand-subgroups",layout:"auto",compute:{module,entryPoint:"main"}});
    }
    await this.subgroupDemandPipeline.prepare();
    return true;
  }
  private clearFramePipeline?: PreparedComputePipeline;
  private collectCasterDamagesPipeline?: PreparedComputePipeline;
  private invalidatePipeline?: PreparedComputePipeline;
  private touchPipeline?: PreparedComputePipeline;
  private collectFreePipeline?: PreparedComputePipeline;
  private allocatePipeline?: PreparedComputePipeline;
  private finalizeIndirectPipeline?: PreparedComputePipeline;
  private resetBatchStatePipeline?: PreparedComputePipeline;
  private prepareOverlayPipeline?: PreparedComputePipeline;
  private finalizeOverlayPipeline?: PreparedComputePipeline;
  private rejectOverflowedDirtyPipeline?: PreparedComputePipeline;
  private rejectUnpreparedMaskedDirtyPipeline?: PreparedComputePipeline;
  private qualifyCurrentDemandPipeline?: PreparedComputePipeline;
  private copyStaticPipeline?: PreparedComputePipeline;
  private prepareCullDispatchPipeline?: PreparedComputePipeline;
  private cullPipeline?: PreparedComputePipeline;
  private clearAtlasPipeline?: PreparedRenderPipeline;
  private flushScratchPipeline?: PreparedRenderPipeline;
  private windRasterPipelines?: readonly PreparedRenderPipeline[];
  private rasterBackPipeline?: PreparedRenderPipeline;
  private rasterNonePipeline?: PreparedRenderPipeline;
  private rasterDynBackPipeline?: PreparedRenderPipeline;
  private rasterDynNonePipeline?: PreparedRenderPipeline;
  private readonly maskedPipelines = new Map<
    string,
    { pipeline: GPURenderPipeline | null; dynPipeline: GPURenderPipeline | null; readonly frameInputsBuffer: GPUBuffer }
  >();
  private maskedPublication: object | null = null;

  private readonly geometryStates = new Map<GPUBuffer, { main: ViewGeometryExecution; execution: ViewGeometryExecution }>();
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly depthViews = new WeakMap<GPUTexture, GPUTextureView>();
  private casterSnapshotsValid = false;
  private casterSnapshotEpoch = -1;
  private committedCasterVersion = -1;
  private committedStreamingContentRevision = -1;
  private readonly lastDemandView = new Float32Array(16);
  private readonly lastDemandCamPos = new Float32Array(4);
  private lastDemandKey = "";
  private staticDemandFrames = 0;
  private generation = 0;
  private destroyed = false;

  private getDepthView(texture: GPUTexture): GPUTextureView {
    let view = this.depthViews.get(texture);
    if (!view) {
      view = texture.createView({ dimension: "2d", aspect: "depth-only" });
      this.depthViews.set(texture, view);
    }
    return view;
  }

  private publishLightingDirectory(command: GPUCommandContext, inputs: LocalVsmEncodeInputs): void {
    if (!inputs.lightingDirectory) {
      return;
    }
    const lightHeadersBuf = this.resources.getBuffer("lightHeaders");
    const faceProjsBuf = this.resources.getBuffer("faceProjections");
    const descriptorsBuf = this.resources.getBuffer("samplingDescriptors");
    const { buffer: dst, plan: dirPlan } = inputs.lightingDirectory;
    if (dirPlan.localShadowHeaderBytes > 0) {
      command.copyBufferToBuffer(
        lightHeadersBuf,
        0,
        dst,
        dirPlan.localShadowHeaderOffset,
        dirPlan.localShadowHeaderBytes
      );
    }
    if (dirPlan.localShadowFaceBytes > 0) {
      command.copyBufferToBuffer(
        faceProjsBuf,
        0,
        dst,
        dirPlan.localShadowFaceOffset,
        dirPlan.localShadowFaceBytes
      );
    }
    if (dirPlan.localShadowDescriptorBytes > 0) {
      command.copyBufferToBuffer(
        descriptorsBuf,
        0,
        dst,
        dirPlan.localShadowDescriptorOffset,
        dirPlan.localShadowDescriptorBytes
      );
    }
    if (dirPlan.localShadowFootprintBytes > 0) {
      command.copyBufferToBuffer(this.resources.getBuffer("constants"), 19 * 4,
        dst, dirPlan.localShadowFootprintOffset, 4);
      command.copyBufferToBuffer(this.resources.getBuffer("diagnostics"), 13 * 4,
        dst, dirPlan.localShadowFootprintOffset + 4, 4);
    }
  }

  constructor(private readonly graphics: GraphicsContext) {
    this.device = graphics.device;
    this.clipDistances = this.device.features.has("clip-distances");
    this.resources = new LocalVsmResources(this.device, graphics.resource_accounting);
  }

  private ensurePipelines(): void {
    if (this.demandPipeline) {
      return;
    }
    if (this.destroyed) {
      throw new Error("LocalVsmPass is destroyed");
    }

    const demandModule = this.device.createShaderModule({
      label: "LocalVSM/demand",
      code: VSM_LOCAL_DEMAND_WGSL,
    });
    this.demandPipeline = new PreparedComputePipeline(this.device, {
      label: "LocalVSM/demand",
      layout: "auto",
      compute: { module: demandModule, entryPoint: "main" },
    });

    const allocModule = this.device.createShaderModule({
      label: "LocalVSM/allocate",
      code: VSM_LOCAL_ALLOCATE_WGSL,
    });
    const makeAlloc = (entryPoint: string) =>
      new PreparedComputePipeline(this.device, {
        label: `LocalVSM/${entryPoint}`,
        layout: "auto",
        compute: { module: allocModule, entryPoint },
      });
    this.clearFramePipeline = makeAlloc("clear_frame");
    this.collectCasterDamagesPipeline = makeAlloc("collect_caster_damages");
    this.invalidatePipeline = makeAlloc("invalidate_stale_slots");
    this.touchPipeline = makeAlloc("touch_and_collect_misses");
    this.collectFreePipeline = makeAlloc("collect_free_slots");
    this.allocatePipeline = makeAlloc("allocate_and_emit_dirty");
    this.finalizeIndirectPipeline = makeAlloc("finalize_indirect");
    this.resetBatchStatePipeline = makeAlloc("reset_batch_state");
    this.prepareOverlayPipeline = makeAlloc("prepare_dynamic_overlay");
    this.finalizeOverlayPipeline = makeAlloc("finalize_dynamic_overlay");
    this.rejectOverflowedDirtyPipeline = makeAlloc("reject_overflowed_dirty");
    this.rejectUnpreparedMaskedDirtyPipeline = makeAlloc("reject_unprepared_masked_dirty");
    this.qualifyCurrentDemandPipeline = makeAlloc("qualify_current_demand");

    const copyModule = this.device.createShaderModule({
      label: "LocalVSM/copy_static_to_scratch",
      code: VSM_LOCAL_COPY_STATIC_WGSL,
    });
    this.copyStaticPipeline = new PreparedComputePipeline(this.device, {
      label: "LocalVSM/copy_static_to_scratch",
      layout: "auto",
      compute: { module: copyModule, entryPoint: "copy_static_to_scratch" },
    });

    const cullModule = this.device.createShaderModule({
      label: "LocalVSM/cull",
      code: VSM_LOCAL_CULL_WGSL,
    });
    this.prepareCullDispatchPipeline = new PreparedComputePipeline(this.device, {
      label: "LocalVSM/prepare_cull_dispatch",
      layout: "auto",
      compute: { module: cullModule, entryPoint: "prepare_cull_dispatch" },
    });
    this.cullPipeline = new PreparedComputePipeline(this.device, {
      label: "LocalVSM/cull_and_bin",
      layout: "auto",
      compute: { module: cullModule, entryPoint: "cull_and_bin" },
    });

    const clearModule = this.device.createShaderModule({
      label: "LocalVSM/clear_atlas",
      code: VSM_LOCAL_CLEAR_WGSL,
    });
    this.clearAtlasPipeline = new PreparedRenderPipeline(this.device, {
      label: "LocalVSM/clear_atlas",
      layout: "auto",
      vertex: { module: clearModule, entryPoint: "clear_vs" },
      fragment: { module: clearModule, entryPoint: "clear_fs", targets: [] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" },
    });

    const flushModule = this.device.createShaderModule({
      label: "LocalVSM/flush_scratch_to_comp",
      code: VSM_LOCAL_FLUSH_SCRATCH_WGSL,
    });
    this.flushScratchPipeline = new PreparedRenderPipeline(this.device, {
      label: "LocalVSM/flush_scratch_to_comp",
      layout: "auto",
      vertex: { module: flushModule, entryPoint: "flush_vs" },
      fragment: { module: flushModule, entryPoint: "flush_fs", targets: [] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" },
    });

    const defaultBanks = activeGeometryBankCount(this.device);
    const makeRaster = (
      cullMode: GPUCullMode,
      binOffset: number,
      label: string,
      useComposite = false,
      banks = defaultBanks,
      windEnabled = false
    ) => {
      const mod = this.device.createShaderModule({
        label,
        code: vsmLocalRasterWgsl(this.clipDistances, binOffset, banks, useComposite, windEnabled),
      });
      return new PreparedRenderPipeline(this.device, {
        label,
        layout: "auto",
        vertex: { module: mod, entryPoint: "vs" },
        ...(this.clipDistances ? {} : { fragment: { module: mod, entryPoint: "fs", targets: [] } }),
        primitive: { topology: "triangle-list", frontFace: "ccw", cullMode },
        depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "greater" },
      });
    };
    this.rasterBankCount = defaultBanks;
    this.rasterBackPipeline = makeRaster("back", 0, "LocalVSM/raster_back", false);
    this.rasterNonePipeline = makeRaster("none", LOCAL_VSM_HALF_DRAW_ITEMS, "LocalVSM/raster_none", false);
    this.rasterDynBackPipeline = makeRaster("back", LOCAL_VSM_DYN_BACK_OFFSET, "LocalVSM/raster_dyn_back", true);
    this.rasterDynNonePipeline = makeRaster("none", LOCAL_VSM_DYN_NONE_OFFSET, "LocalVSM/raster_dyn_none", true);
    this.windRasterPipelines = [
      makeRaster("back", 0, "LocalVSM/wind_raster_back", false, defaultBanks, true),
      makeRaster("none", LOCAL_VSM_HALF_DRAW_ITEMS, "LocalVSM/wind_raster_none", false, defaultBanks, true),
      makeRaster("back", LOCAL_VSM_DYN_BACK_OFFSET, "LocalVSM/wind_raster_dyn_back", true, defaultBanks, true),
      makeRaster("none", LOCAL_VSM_DYN_NONE_OFFSET, "LocalVSM/wind_raster_dyn_none", true, defaultBanks, true),
    ];
  }

  private rasterBankCount = 1;

  private pipelinesPrepared = false;
  private prepareJob: Promise<void> | null = null;

  get pipelinesReady(): boolean {
    return this.pipelinesPrepared;
  }

  async preparePipelines(
    runtime?: Readonly<{ hierarchyMaxDepth?: number; banks?: number }>
  ): Promise<void> {
    const includeDeepFallback = (runtime?.hierarchyMaxDepth ?? 0) > 12;
    const ensureGeometry =
      runtime !== undefined
        ? ViewGeometryExecution.preparePipelines(this.graphics, runtime.banks, { includeDeepFallback })
        : undefined;
    if (this.pipelinesPrepared) {
      if (ensureGeometry) await ensureGeometry;
      return;
    }
    if (this.prepareJob !== null) {
      await (ensureGeometry ? Promise.all([this.prepareJob, ensureGeometry]) : this.prepareJob);
      return;
    }
    this.ensurePipelines();
    this.prepareJob = Promise.all([
      ...(ensureGeometry ? [ensureGeometry] : []),
      ViewGeometryExecution.prepareWorkGate(this.graphics),
      this.demandPipeline!.prepare(),
      ...(this.subgroupDemandEnabled?[this.prepareSubgroupDemand()]:[]),
      this.clearFramePipeline!.prepare(),
      this.collectCasterDamagesPipeline!.prepare(),
      this.invalidatePipeline!.prepare(),
      this.touchPipeline!.prepare(),
      this.collectFreePipeline!.prepare(),
      this.allocatePipeline!.prepare(),
      this.finalizeIndirectPipeline!.prepare(),
      this.resetBatchStatePipeline!.prepare(),
      this.prepareOverlayPipeline!.prepare(),
      this.finalizeOverlayPipeline!.prepare(),
      this.rejectOverflowedDirtyPipeline!.prepare(),
      this.rejectUnpreparedMaskedDirtyPipeline!.prepare(),
      this.qualifyCurrentDemandPipeline!.prepare(),
      this.copyStaticPipeline!.prepare(),
      this.prepareCullDispatchPipeline!.prepare(),
      this.cullPipeline!.prepare(),
      this.clearAtlasPipeline!.prepare(),
      this.flushScratchPipeline!.prepare(),
      this.rasterBackPipeline!.prepare(),
      this.rasterNonePipeline!.prepare(),
      this.rasterDynBackPipeline!.prepare(),
      this.rasterDynNonePipeline!.prepare(),
      ...this.windRasterPipelines!.map((pipeline) => pipeline.prepare()),
    ])
      .then(() => {
        this.pipelinesPrepared = true;
      })
      .finally(() => {
        this.prepareJob = null;
      });
    return this.prepareJob;
  }

  private ensureGeometryExecution(
    inputs: LocalVsmEncodeInputs,
    command: GPUCommandContext
  ): ViewGeometryExecution {
    const existing = this.geometryStates.get(inputs.cameraBuffer);
    if (existing && existing.main === inputs.mainExecution) {
      return existing.execution;
    }
    const execution = new ViewGeometryExecution(
      this.graphics,
      inputs.runtime,
      inputs.scene,
      inputs.cameraBuffer,
      undefined,
      false,
      existing?.execution,
      "opaque",
      inputs.mainExecution.instances,
      undefined,
      undefined,
      inputs.mainExecution.globalWindOwner
    );
    this.geometryStates.set(inputs.cameraBuffer, { main: inputs.mainExecution, execution });
    if (existing) {
      command.destroyAfterGpuDone({ destroy: () => existing.execution.destroy() });
    }
    return execution;
  }

  /**
   * Run the complete GPU-driven Local Light VSM pipeline for the current frame.
   * When `inputs.plan.active` is false, encodes 0 passes and releases buffers (A5).
   */
  encode(command: GPUCommandContext, inputs: LocalVsmEncodeInputs): void {
    this.usedSubgroupDemand=false;
    this.demandWords=0;
    if (this.destroyed) {
      throw new Error("LocalVsmPass is destroyed");
    }
    const { plan, vsmResources } = inputs;
    if (
      !plan.active ||
      vsmResources.profile === "shadow-disabled" ||
      !vsmResources.atlasDepthView ||
      vsmResources.capabilities.localReservedSlots <= 0
    ) {
      return;
    }

    this.ensurePipelines();
    const { base: localSlotBase, count: localSlotCount } = vsmResources.localSlotRange;
    const wasAllocated = this.resources.isAllocated && this.resources.slotCount === localSlotCount;
    this.resources.ensureAllocated(localSlotCount, (old) => command.destroyAfterGpuDone(old));
    if (!wasAllocated) {
      this.casterSnapshotsValid = false;
      this.casterSnapshotEpoch = -1;
      this.committedCasterVersion = -1;
      this.committedStreamingContentRevision = -1;
    }
    const highWaterCount = Math.min(0xffffff, Math.max(0, inputs.scene.highWaterCount >>> 0));
    const snapshotRegrew = this.resources.ensureCasterCapacity(highWaterCount, (old) =>
      command.destroyAfterGpuDone(old)
    );
    const revertDynamic = captureAmortizationOff("revert.vsm-local-dynamic-invalidation");
    const epochChanged = this.casterSnapshotEpoch !== inputs.scene.resourceEpoch;
    const currentStreamingRev = inputs.streamingContentRevision ?? 0;
    const streamingChanged =
      this.committedStreamingContentRevision !== -1 &&
      currentStreamingRev !== this.committedStreamingContentRevision;
    const needInitSnapshots = !revertDynamic && (!this.casterSnapshotsValid || epochChanged || snapshotRegrew);
    const forceGlobalSceneInvalidate =
      streamingChanged ||
      (!revertDynamic &&
        this.casterSnapshotsValid &&
        (epochChanged || snapshotRegrew) &&
        plan.staticSceneVersion !== this.committedCasterVersion);
    const checkCasterDamage =
      !revertDynamic &&
      !needInitSnapshots &&
      plan.staticSceneVersion !== this.committedCasterVersion;

    // Camera equality is not proof of current receiver coverage or completed
    // page demand. Never skip the current producer based on a CPU time count.
    // The geometry consumer can instead be gated by the actual current dirty
    // queue after demand/allocation in this same command.
    // 0. Traverse scene Mesh + VG clusters inside the active local lights' union AABB.
    const localExecution = this.ensureGeometryExecution(inputs, command);
    const sharedGen = inputs.mainExecution.currentGeneration;
    const gen = sharedGen >= 1 && sharedGen < 0xffffffff ? sharedGen : ++this.generation;


    const revertDynamicF2 = captureAmortizationOff("revert.local-vsm-dynamic-f2");
    const revertPcssQuality = captureAmortizationOff("revert.m2f-local-vsm-pcss-quality");
    let movedLightCount = 0;
    let movedFaceCount = 0;
    for (let i = 0; i < plan.lightCount; i++) {
      if ((plan.headerWords[i * LOCAL_VSM_LIGHT_HEADER_WORDS + 3]! & 0x10000) !== 0) {
        movedLightCount++;
        movedFaceCount += plan.headerWords[i * LOCAL_VSM_LIGHT_HEADER_WORDS + 1]! >>> 0;
      }
    }
    // Upload per-frame uniforms, light headers, and face projections. Capacity
    // governs actual service/debt, never the requested receiver mip or taps.
    const baseBudget = inputs.dirtyPageBudget ?? Math.min(localSlotCount, 96);
    const dynamicBudget =
      !revertDynamicF2 && movedLightCount > 0
        ? Math.max(baseBudget, revertPcssQuality ? 384 : movedFaceCount <= 18 ? 640 : 512)
        : baseBudget;
    const dirtyBudget = Math.min(localSlotCount, Math.max(1, dynamicBudget));
    for (let i = 0; i < 16; i++) {
      this.constantsF32[i] = inputs.inverseViewProjection[i]!;
    }
    this.constantsF32[16] = inputs.cameraPosition[0];
    this.constantsF32[17] = inputs.cameraPosition[1];
    this.constantsF32[18] = inputs.cameraPosition[2];
    this.constantsF32[19] = (2.0 * Math.max(0.05, inputs.tanHalfFovY)) / Math.max(1, inputs.height);
    this.constantsU32[20] = inputs.width >>> 0;
    this.constantsU32[21] = inputs.height >>> 0;
    this.constantsU32[22] = plan.lightCount >>> 0;
    this.constantsU32[23] = plan.faceCount >>> 0;
    this.constantsU32[24] = vsmResources.capabilities.atlasPagesPerAxis >>> 0;
    this.constantsU32[25] = localSlotBase >>> 0;
    this.constantsU32[26] = localSlotCount >>> 0;
    this.constantsU32[27] = plan.frameSerial >>> 0;
    this.constantsU32[28] =
      ((vsmResources.capabilities.atlasWidth & 0xffff) |
        ((vsmResources.capabilities.atlasHeight & 0xffff) << 16)) >>>
      0;
    this.constantsU32[29] = plan.staticSceneVersion >>> 0;
    const compPoolCount = revertDynamic ? 0 : localVsmCompositeSlotQuota(localSlotCount);
    this.constantsU32[30] = ((dirtyBudget & 0xffff) | ((compPoolCount & 0xffff) << 16)) >>> 0;
    const windEnabled = Boolean(inputs.runtime.nativeMaterials?.hasWindAnimated);
    // Demand page set depends on camera/viewport/light/face/slot layout and moving instances — NOT on
    // viewDependentCoverage casterRevision ticks (collectCasterDamages + invalidate still run when casters change).
    const demandKey = `${inputs.width}x${inputs.height}:${plan.lightCount}:${plan.faceCount}:${localSlotCount}`;
    const viewMat = inputs.viewMatrix;
    let cameraUnchanged =
      viewMat !== undefined &&
      this.lastDemandKey === demandKey &&
      Math.abs(this.lastDemandCamPos[0]! - inputs.cameraPosition[0]) <= 1e-6 &&
      Math.abs(this.lastDemandCamPos[1]! - inputs.cameraPosition[1]) <= 1e-6 &&
      Math.abs(this.lastDemandCamPos[2]! - inputs.cameraPosition[2]) <= 1e-6 &&
      Math.abs(this.lastDemandCamPos[3]! - inputs.tanHalfFovY) <= 1e-6;
    if (cameraUnchanged && viewMat !== undefined) {
      for (let i = 0; i < 16; i++) {
        if (Math.abs(this.lastDemandView[i]! - viewMat[i]!) > 1e-6) {
          cameraUnchanged = false;
          break;
        }
      }
    }
    const canKeepDemand =
      cameraUnchanged &&
      !needInitSnapshots &&
      !forceGlobalSceneInvalidate &&
      !inputs.hasMovingInstances &&
      movedLightCount === 0 &&
      !plan.anyTransformChanged &&
      plan.lightCount > 0;
    if (canKeepDemand) {
      this.staticDemandFrames++;
    } else {
      this.staticDemandFrames = 0;
      this.lastDemandKey = demandKey;
      this.lastDemandCamPos[0] = inputs.cameraPosition[0];
      this.lastDemandCamPos[1] = inputs.cameraPosition[1];
      this.lastDemandCamPos[2] = inputs.cameraPosition[2];
      this.lastDemandCamPos[3] = inputs.tanHalfFovY;
      if (viewMat !== undefined) {
        for (let i = 0; i < 16; i++) {
          this.lastDemandView[i] = viewMat[i]!;
        }
      }
    }
    // Union 2 TAA jitter phases into requested_bits (frames 0..1), then skip full-screen demand on static frames >= 2.
    const keepRequestedBits = this.staticDemandFrames >= 1;
    const skipStaticDemand = this.staticDemandFrames >= 2;

    const ctrlLow =
      (needInitSnapshots ? 1 : 0) |
      (checkCasterDamage ? 2 : 0) |
      (forceGlobalSceneInvalidate ? 4 : 0) |
      (revertDynamic ? 8 : 0) |
      (plan.anyTransformChanged ? 16 : 0) |
      (revertDynamicF2 ? 64 : 0) |
      (revertPcssQuality ? 256 : 0) |
      (keepRequestedBits ? 512 : 0) |
      (windEnabled ? 128 : 0);
    this.constantsU32[31] = ((highWaterCount << 10) | ctrlLow) >>> 0;

    const constantsBuf = this.resources.getBuffer("constants");
    const lightHeadersBuf = this.resources.getBuffer("lightHeaders");
    const sourceOpticsBuf = this.resources.getBuffer("sourceOptics");
    const faceProjsBuf = this.resources.getBuffer("faceProjections");
    const pageTableBuf = this.resources.getBuffer("pageTable");
    const descriptorsBuf = this.resources.getBuffer("samplingDescriptors");
    const metaTableBuf = this.resources.getBuffer("metaTable");
    const requestedBitsBuf = this.resources.getBuffer("requestedBits");
    const priorityBuf = this.resources.getBuffer("priorityTable");
    const dirtyPagesBuf = this.resources.getBuffer("dirtyPages");
    const dirtyFaceMaskBuf = this.resources.getBuffer("dirtyFaceMask");
    const indirectArgsBuf = this.resources.getBuffer("indirectArgs");
    const cullIndirectBuf = this.resources.getBuffer("cullIndirect");
    const drawItemsBuf = this.resources.getBuffer("drawItems");
    const diagnosticsBuf = this.resources.getBuffer("diagnostics");
    const casterSnapshotsBuf = this.resources.getBuffer("casterSnapshots");
    const casterDamagesBuf = this.resources.getBuffer("casterDamages");
    const scratchDepthBuf = this.resources.getBuffer("scratchDepth");

    command.writeBuffer(constantsBuf, 0, this.constantsScratch, 0, LOCAL_VSM_CONSTANTS_BYTES);
    command.writeBuffer(
      lightHeadersBuf,
      0,
      plan.headerWords.buffer,
      plan.headerWords.byteOffset,
      plan.lightCount * LOCAL_VSM_LIGHT_HEADER_BYTES
    );
    command.writeBuffer(sourceOpticsBuf,0,plan.sourceOptics.buffer,plan.sourceOptics.byteOffset,plan.lightCount*32);
    command.writeBuffer(
      faceProjsBuf,
      0,
      plan.faceWords.buffer,
      plan.faceWords.byteOffset,
      plan.faceCount * LOCAL_VSM_FACE_PROJ_BYTES
    );

    const clearFramePipe = this.clearFramePipeline!.requirePrepared();
    const collectCasterDamagesPipe = this.collectCasterDamagesPipeline!.requirePrepared();
    const invalidatePipe = this.invalidatePipeline!.requirePrepared();
    const subgroupReady=this.subgroupDemandEnabled&&this.subgroupDemandPipeline?.isPrepared===true;
    const demandPipe = subgroupReady?this.subgroupDemandPipeline!.requirePrepared():this.demandPipeline!.requirePrepared();
    const touchPipe = this.touchPipeline!.requirePrepared();
    const collectFreePipe = this.collectFreePipeline!.requirePrepared();
    const allocatePipe = this.allocatePipeline!.requirePrepared();
    const finalizePipe = this.finalizeIndirectPipeline!.requirePrepared();
    const resetBatchPipe = this.resetBatchStatePipeline!.requirePrepared();
    const prepareOverlayPipe = this.prepareOverlayPipeline!.requirePrepared();
    const finalizeOverlayPipe = this.finalizeOverlayPipeline!.requirePrepared();
    const copyStaticPipe = this.copyStaticPipeline!.requirePrepared();
    const prepCullPipe = this.prepareCullDispatchPipeline!.requirePrepared();
    const cullPipe = this.cullPipeline!.requirePrepared();
    const clearAtlasPipe = this.clearAtlasPipeline!.requirePrepared();
    const flushScratchPipe = this.flushScratchPipeline!.requirePrepared();
    const wind = inputs.mainExecution.globalWindOwner.bindings;
    const [rasterBackPipe, rasterNonePipe, rasterDynBackPipe, rasterDynNonePipe] = (windEnabled
      ? this.windRasterPipelines!
      : [this.rasterBackPipeline!, this.rasterNonePipeline!, this.rasterDynBackPipeline!, this.rasterDynNonePipeline!]
    ).map((pipeline) => pipeline.requirePrepared()) as [GPURenderPipeline, GPURenderPipeline, GPURenderPipeline, GPURenderPipeline];
    const windEntries: GPUBindGroupEntry[] = windEnabled ? [
      { binding: 6, resource: { buffer: inputs.scene.instances } },
      { binding: 7, resource: { buffer: wind.uniformBuffer } },
      { binding: 8, resource: wind.textureView },
      { binding: 9, resource: wind.sampler },
    ] : [];

    const makeAllocGroup = (pipeline: GPUComputePipeline, label: string, bindings: readonly number[]) => {
      const map: Record<number, GPUBuffer> = {
        0: constantsBuf,
        1: faceProjsBuf,
        2: pageTableBuf,
        3: descriptorsBuf,
        4: metaTableBuf,
        5: requestedBitsBuf,
        6: priorityBuf,
        7: dirtyPagesBuf,
        8: dirtyFaceMaskBuf,
        9: drawItemsBuf,
        10: indirectArgsBuf,
        11: diagnosticsBuf,
        12: inputs.scene.instances,
        13: casterSnapshotsBuf,
        14: casterDamagesBuf,
        15: wind.uniformBuffer,
      };
      return this.bindGroups.create(this.device, {
        label,
        layout: pipeline.getBindGroupLayout(0),
        entries: bindings.map((binding) => ({ binding, resource: { buffer: map[binding]! } })),
      });
    };

    const totalEntries = plan.faceCount * LOCAL_VSM_FACE_STRIDE;
    const totalWords = Math.ceil(totalEntries / 32);
    const clearWorkItems = Math.max(totalWords, plan.faceCount * 43, LOCAL_VSM_MAX_FACES);

    // V2-W1: Merge stages 1a-2c (clear/invalidate/demand/touch/collect/allocate/finalize) into ONE GPUComputePassEncoder.
    const demandGroup = this.bindGroups.create(this.device, {
      label: "LocalVSM/demand_bg",
      layout: demandPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: constantsBuf } },
        { binding: 1, resource: this.getDepthView(inputs.depthTexture) },
        { binding: 2, resource: { buffer: lightHeadersBuf } },
        { binding: 3, resource: { buffer: faceProjsBuf } },
        { binding: 4, resource: { buffer: requestedBitsBuf } },
        { binding: 5, resource: { buffer: sourceOpticsBuf } },
      ],
    });
    const qW = inputs.width;
    const qH = inputs.height;

    const allocPass = beginNativeComputePass(command, SCOPE_LOCAL_VSM_ALLOCATE, {
      label: "LocalVSM/demand_and_allocate",
    });
    allocPass.setPipeline(clearFramePipe);
    allocPass.setBindGroup(
      0,
      makeAllocGroup(clearFramePipe, "LocalVSM/clear_frame", [0, 5, 7, 8, 9, 10, 11, 14])
    );
    allocPass.dispatchWorkgroups(Math.ceil(clearWorkItems / 64));

    if ((needInitSnapshots || checkCasterDamage || windEnabled) && highWaterCount > 0) {
      const dmgGroups = Math.ceil(highWaterCount / 64);
      allocPass.setPipeline(collectCasterDamagesPipe);
      allocPass.setBindGroup(
        0,
        makeAllocGroup(collectCasterDamagesPipe, "LocalVSM/collect_caster_damages", [0, 12, 13, 14, 15])
      );
      allocPass.dispatchWorkgroups(Math.min(dmgGroups, 65535), Math.ceil(dmgGroups / 65535));
    }

    allocPass.setPipeline(invalidatePipe);
    allocPass.setBindGroup(
      0,
      makeAllocGroup(invalidatePipe, "LocalVSM/invalidate", [0, 1, 2, 3, 4, 14, 15])
    );
    allocPass.dispatchWorkgroups(Math.ceil(localSlotCount / 64));

    this.usedSubgroupDemand=subgroupReady;
    this.demandWords=totalWords;
    if (!skipStaticDemand) {
      allocPass.setPipeline(demandPipe);
      allocPass.setBindGroup(0, demandGroup);
      allocPass.dispatchWorkgroups(Math.ceil(qW / 8), Math.ceil(qH / 8));
    }

    allocPass.setPipeline(touchPipe);
    allocPass.setBindGroup(
      0,
      makeAllocGroup(touchPipe, "LocalVSM/touch", [0, 1, 2, 4, 5, 6, 8, 9, 11])
    );
    allocPass.dispatchWorkgroups(Math.ceil(totalWords / 64));

    allocPass.setPipeline(collectFreePipe);
    allocPass.setBindGroup(
      0,
      makeAllocGroup(collectFreePipe, "LocalVSM/collect_free", [0, 4, 9])
    );
    allocPass.dispatchWorkgroups(Math.ceil(localSlotCount / 64));

    allocPass.setPipeline(allocatePipe);
    allocPass.setBindGroup(
      0,
      makeAllocGroup(allocatePipe, "LocalVSM/allocate_misses", [0, 1, 2, 3, 4, 7, 8, 9, 11])
    );
    allocPass.dispatchWorkgroups(Math.ceil(localSlotCount / 64));

    allocPass.setPipeline(finalizePipe);
    allocPass.setBindGroup(
      0,
      makeAllocGroup(finalizePipe, "LocalVSM/finalize_indirect", [0, 7, 9, 10, 11])
    );
    allocPass.dispatchWorkgroups(1);
    allocPass.end();

    localExecution.begin(command, {
      hierarchyView: localUnionHierarchyView(
        plan.unionBoundsMin,
        plan.unionBoundsMax,
        inputs.cameraPosition,
        inputs.height,
        inputs.tanHalfFovY
      ),
      shadowTiles: undefined,
      workGate: dirtyPagesBuf,
      viewportWidth: Math.max(1, inputs.width),
      sse: Math.max(1.0, inputs.sseThreshold ?? 1.0),
      generation: gen,
      feedbackFrame: inputs.demandFrameIndex ?? gen,
      previousHzb: null,
      requiredFlags: GPU_INSTANCE_FLAGS.CastsShadow,
      excludedFlags: GPU_INSTANCE_FLAGS.NonBlockingTransparentShadow,
      demandFlags: GEOMETRY_PAGE_DEMAND_MAX_PRIORITY | GEOMETRY_PAGE_DEMAND_FLAG_SHADOW,
      coneEnabled: false,
    });

    // 3. Mesh + VG cluster culling against active dirty faces & dirty pages (0 workgroups when cached!)
    const winnerGeo = nativeWinnerGeometry(localExecution, inputs.runtime);
    const rasterDirBuf = inputs.runtime.nativeMaterials!.publication.rasterDirectory;
    const banks = winnerGeo.banks;
    if (banks.length !== this.rasterBankCount) {
      throw new Error(
        `LocalVsmPass bank count mismatch: compiled for ${this.rasterBankCount}, runtime has ${banks.length}`
      );
    }

    const prepCullGroup0 = this.bindGroups.create(this.device, {
      label: "LocalVSM/prep_cull_g0",
      layout: prepCullPipe.getBindGroupLayout(0),
      entries: [{ binding: 2, resource: { buffer: winnerGeo.completion } }],
    });
    const prepCullGroup1 = this.bindGroups.create(this.device, {
      label: "LocalVSM/prep_cull_g1",
      layout: prepCullPipe.getBindGroupLayout(1),
      entries: [
        { binding: 1, resource: { buffer: dirtyPagesBuf } },
        { binding: 2, resource: { buffer: dirtyFaceMaskBuf } },
        { binding: 5, resource: { buffer: cullIndirectBuf } },
      ],
    });

    const cullGroup0 = this.bindGroups.create(this.device, {
      label: "LocalVSM/cull_g0",
      layout: cullPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: constantsBuf } },
        { binding: 1, resource: { buffer: winnerGeo.instances } },
        { binding: 2, resource: { buffer: winnerGeo.completion } },
        { binding: 3, resource: { buffer: winnerGeo.residentClusters } },
      ],
    });
    const cullGroup1 = this.bindGroups.create(this.device, {
      label: "LocalVSM/cull_g1",
      layout: cullPipe.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: { buffer: faceProjsBuf } },
        { binding: 1, resource: { buffer: dirtyPagesBuf } },
        { binding: 2, resource: { buffer: dirtyFaceMaskBuf } },
        { binding: 3, resource: { buffer: rasterDirBuf } },
        { binding: 4, resource: { buffer: drawItemsBuf } },
        { binding: 5, resource: { buffer: indirectArgsBuf } },
        { binding: 6, resource: { buffer: diagnosticsBuf } },
        { binding: 7, resource: { buffer: wind.uniformBuffer } },
      ],
    });

    // 3. Select Mesh + VG batches, cull against dirty pages, and clear+rasterize in ONE atlas render pass
    const clearBg = this.bindGroups.create(this.device, {
      label: "LocalVSM/clear_atlas_bg",
      layout: clearAtlasPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: constantsBuf } },
        { binding: 1, resource: { buffer: dirtyPagesBuf } },
      ],
    });
    const copyStaticBg = this.bindGroups.create(this.device, {
      label: "LocalVSM/copy_static_bg",
      layout: copyStaticPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: constantsBuf } },
        { binding: 1, resource: { buffer: dirtyPagesBuf } },
        { binding: 2, resource: { buffer: dirtyFaceMaskBuf } },
        { binding: 3, resource: vsmResources.atlasDepthView! },
        { binding: 4, resource: { buffer: scratchDepthBuf } },
      ],
    });
    const flushScratchBg = this.bindGroups.create(this.device, {
      label: "LocalVSM/flush_scratch_bg",
      layout: flushScratchPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: constantsBuf } },
        { binding: 1, resource: { buffer: dirtyPagesBuf } },
        { binding: 2, resource: { buffer: dirtyFaceMaskBuf } },
        { binding: 3, resource: { buffer: scratchDepthBuf } },
      ],
    });
    const makeRasterGroups = (pipe: GPURenderPipeline, tag: string) => [
      this.bindGroups.create(this.device, {
        label: `LocalVSM/${tag}_g0`,
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: constantsBuf } },
          { binding: 1, resource: { buffer: winnerGeo.instances } },
          { binding: 2, resource: { buffer: winnerGeo.completion } },
          { binding: 3, resource: { buffer: winnerGeo.residentClusters } },
          ...banks.map((bank, i) => ({ binding: 4 + i, resource: { buffer: bank } })),
        ],
      }),
      this.bindGroups.create(this.device, {
        label: `LocalVSM/${tag}_g1`,
        layout: pipe.getBindGroupLayout(1),
        entries: [
          { binding: 0, resource: { buffer: faceProjsBuf } },
          { binding: 1, resource: { buffer: dirtyPagesBuf } },
          { binding: 2, resource: { buffer: drawItemsBuf } },
          ...windEntries,
        ],
      }),
    ] as const;

    const [backG0, backG1] = makeRasterGroups(rasterBackPipe, "raster_back");
    const [noneG0, noneG1] = makeRasterGroups(rasterNonePipe, "raster_none");
    const [dynBackG0, dynBackG1] = makeRasterGroups(rasterDynBackPipe, "raster_dyn_back");
    const [dynNoneG0, dynNoneG1] = makeRasterGroups(rasterDynNonePipe, "raster_dyn_none");

    // Lazily compile masked AlphaTest local-VSM pipelines ONLY when masked rasterClasses exist (0 cost on opaque scenes).
    const pub = inputs.runtime.nativeMaterials?.publication ?? null;
    if (this.maskedPublication !== pub) {
      this.destroyMaskedPipelines(command);
      this.maskedPublication = pub;
    }
    let maskedUnprepared = false;
    const maskedDraws: {
      readonly pipeline: GPURenderPipeline;
      readonly dynPipeline: GPURenderPipeline | null;
      readonly g0: GPUBindGroup;
      readonly g1: GPUBindGroup;
      readonly g2: GPUBindGroup;
    }[] = [];
    if (pub && pub.rasterClasses.length > 1) {
      for (let classIdx = 1; classIdx < pub.rasterClasses.length; classIdx++) {
        const route = pub.rasterClasses[classIdx]!;
        if (!route.program) {
          continue;
        }
        const hashed = Boolean(route.hashed);
        const key = `${classIdx}:${banks.length}:${hashed ? 1 : 0}:${windEnabled ? 1 : 0}`;
        let cached = this.maskedPipelines.get(key);
        if (cached === undefined) {
          const code = vsmLocalMaskedRasterWgsl(
            route.program,
            this.clipDistances,
            LOCAL_VSM_MASKED_OFFSET,
            classIdx,
            hashed,
            banks.length,
            false,
            windEnabled
          );
          const dynCode = vsmLocalMaskedRasterWgsl(
            route.program,
            this.clipDistances,
            LOCAL_VSM_DYN_MASKED_OFFSET,
            classIdx,
            hashed,
            banks.length,
            true,
            windEnabled
          );
          const mod = this.device.createShaderModule({
            label: `LocalVSM/raster_masked_${classIdx}`,
            code
          });
          const dynMod = this.device.createShaderModule({
            label: `LocalVSM/raster_dyn_masked_${classIdx}`,
            code: dynCode
          });
          const g0Layout = this.device.createBindGroupLayout({
            entries: [
              { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
              { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
              { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
              { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
              ...banks.map((_, i) => ({
                binding: 4 + i,
                visibility: GPUShaderStage.VERTEX,
                buffer: { type: "read-only-storage" as const }
              }))
            ]
          });
          const g1Layout = this.device.createBindGroupLayout({
            entries: [
              { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
              { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
              { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
              { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
              { binding: 4, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
              { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
              ...(windEnabled ? [
                { binding: 6, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" as const } },
                { binding: 7, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" as const } },
                { binding: 8, visibility: GPUShaderStage.VERTEX, texture: { sampleType: "float" as const } },
                { binding: 9, visibility: GPUShaderStage.VERTEX, sampler: { type: "filtering" as const } },
              ] : [])
            ]
          });
          const g2Layout = this.device.createBindGroupLayout({
            entries: route.layoutEntries.map((entry) => ({
              ...entry,
              visibility: GPUShaderStage.FRAGMENT
            }))
          });
          const pipeLayout = this.device.createPipelineLayout({ bindGroupLayouts: [g0Layout, g1Layout, g2Layout] });
          const frameInputsBuffer = this.device.createBuffer({
            label: `LocalVSM/masked_frame_inputs_${classIdx}`,
            size: Math.max(16, route.frameInputs.byteLength),
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
          });
          this.device.queue.writeBuffer(frameInputsBuffer, 0, route.frameInputs);
          const entry: {
            pipeline: GPURenderPipeline | null;
            dynPipeline: GPURenderPipeline | null;
            readonly frameInputsBuffer: GPUBuffer;
          } = {
            pipeline: null,
            dynPipeline: null,
            frameInputsBuffer
          };
          this.maskedPipelines.set(key, entry);
          // Card D3: compile masked LocalVSM PSOs asynchronously (0 sync compiles in main loop).
          void PipelineCompilationQueue.forDevice(this.device)
            .run(
              () =>
                this.device.createRenderPipelineAsync({
                  label: `LocalVSM/raster_masked_${classIdx}`,
                  layout: pipeLayout,
                  vertex: { module: mod, entryPoint: "vs" },
                  fragment: { module: mod, entryPoint: "fs", targets: [] },
                  primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "none" },
                  depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "greater" }
                }),
              `LocalVSM/raster_masked_${classIdx}`,
              PipelineCompilationPriority.Normal
            )
            .then(
              (pipeline) => {
                if (this.maskedPipelines.get(key) === entry) {
                  entry.pipeline = pipeline;
                }
              },
              () => undefined
            );
          void PipelineCompilationQueue.forDevice(this.device)
            .run(
              () =>
                this.device.createRenderPipelineAsync({
                  label: `LocalVSM/raster_dyn_masked_${classIdx}`,
                  layout: pipeLayout,
                  vertex: { module: dynMod, entryPoint: "vs" },
                  fragment: { module: dynMod, entryPoint: "fs", targets: [] },
                  primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "none" },
                  depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "greater" }
                }),
              `LocalVSM/raster_dyn_masked_${classIdx}`,
              PipelineCompilationPriority.Normal
            )
            .then(
              (pipeline) => {
                if (this.maskedPipelines.get(key) === entry) {
                  entry.dynPipeline = pipeline;
                }
              },
              () => undefined
            );
          cached = entry;
        }
        if (cached.pipeline === null || (compPoolCount > 0 && cached.dynPipeline === null)) {
          maskedUnprepared = true;
          continue;
        }
        const g0 = this.bindGroups.create(this.device, {
          label: `LocalVSM/masked_${classIdx}_g0`,
          layout: cached.pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: constantsBuf } },
            { binding: 1, resource: { buffer: winnerGeo.instances } },
            { binding: 2, resource: { buffer: winnerGeo.completion } },
            { binding: 3, resource: { buffer: winnerGeo.residentClusters } },
            ...banks.map((bank, i) => ({ binding: 4 + i, resource: { buffer: bank } }))
          ]
        });
        const g1 = this.bindGroups.create(this.device, {
          label: `LocalVSM/masked_${classIdx}_g1`,
          layout: cached.pipeline.getBindGroupLayout(1),
          entries: [
            { binding: 0, resource: { buffer: faceProjsBuf } },
            { binding: 1, resource: { buffer: dirtyPagesBuf } },
            { binding: 2, resource: { buffer: drawItemsBuf } },
            { binding: 3, resource: { buffer: pub.rasterConstants } },
            { binding: 4, resource: { buffer: pub.rasterDirectory } },
            { binding: 5, resource: { buffer: cached.frameInputsBuffer } },
            ...windEntries
          ]
        });
        const g2 = this.bindGroups.create(this.device, {
          label: `LocalVSM/masked_${classIdx}_g2`,
          layout: cached.pipeline.getBindGroupLayout(2),
          entries: [...route.materialEntries]
        });
        maskedDraws.push({ pipeline: cached.pipeline, dynPipeline: cached.dynPipeline, g0, g1, g2 });
      }
    }

    const prepareOverlayBg = makeAllocGroup(
      prepareOverlayPipe,
      "LocalVSM/prepare_overlay",
      [0, 2, 3, 4, 7, 8, 10, 11]
    );
    const resetBatchBg = makeAllocGroup(resetBatchPipe, "LocalVSM/reset_batch", [8, 10]);

    let clearedDirty = false;
    localExecution.selectBatches(command, (first) => {
      // V2-W1 + R2.09: Per-batch reset + prepCull + 6-bin cull + exact on-demand composite slot pairing.
      const cullPass = beginNativeComputePass(command, SCOPE_LOCAL_VSM_RASTER, {
        label: "LocalVSM/prep_and_cull",
      });
      if (!first) {
        cullPass.setPipeline(resetBatchPipe);
        cullPass.setBindGroup(0, resetBatchBg);
        cullPass.dispatchWorkgroups(1);
      }
      cullPass.setPipeline(prepCullPipe);
      cullPass.setBindGroup(0, prepCullGroup0);
      cullPass.setBindGroup(1, prepCullGroup1);
      cullPass.dispatchWorkgroups(1);

      cullPass.setPipeline(cullPipe);
      cullPass.setBindGroup(0, cullGroup0);
      cullPass.setBindGroup(1, cullGroup1);
      cullPass.dispatchWorkgroupsIndirect(cullIndirectBuf, 0);

      if (compPoolCount > 0) {
        cullPass.setPipeline(prepareOverlayPipe);
        cullPass.setBindGroup(0, prepareOverlayBg);
        cullPass.dispatchWorkgroups(1);
      }
      cullPass.end();

      // Pass A: Static-dirty clear & static caster raster into immutable static slots (0 draws on dynamic-only frames!).
      const renderPass = beginNativeRenderPass(command, SCOPE_LOCAL_VSM_RASTER, {
        label: "LocalVSM/atlas_raster",
        colorAttachments: [],
        depthStencilAttachment: {
          view: vsmResources.atlasDepthView!,
          depthLoadOp: "load",
          depthStoreOp: "store",
        },
      });
      if (!clearedDirty) {
        clearedDirty = true;
        renderPass.setPipeline(clearAtlasPipe);
        renderPass.setBindGroup(0, clearBg);
        renderPass.drawIndirect(indirectArgsBuf, 0);
      }

      renderPass.setPipeline(rasterBackPipe);
      renderPass.setBindGroup(0, backG0);
      renderPass.setBindGroup(1, backG1);
      renderPass.drawIndirect(indirectArgsBuf, 16);

      renderPass.setPipeline(rasterNonePipe);
      renderPass.setBindGroup(0, noneG0);
      renderPass.setBindGroup(1, noneG1);
      renderPass.drawIndirect(indirectArgsBuf, 32);

      for (const m of maskedDraws) {
        renderPass.setPipeline(m.pipeline);
        renderPass.setBindGroup(0, m.g0);
        renderPass.setBindGroup(1, m.g1);
        renderPass.setBindGroup(2, m.g2);
        renderPass.drawIndirect(indirectArgsBuf, 48);
      }
      renderPass.end();

      if (compPoolCount > 0) {
        // Pass B: Copy immutable static depth -> scratchDepth for ONLY dynamic-hit pages (0 WGs when static!).
        const copyPass = beginNativeComputePass(command, SCOPE_LOCAL_VSM_RASTER, {
          label: "LocalVSM/copy_static_to_scratch",
        });
        copyPass.setPipeline(copyStaticPipe);
        copyPass.setBindGroup(0, copyStaticBg);
        copyPass.dispatchWorkgroupsIndirect(indirectArgsBuf, 128);
        copyPass.end();

        // Pass C: Flush static scratch -> paired composite_slot (depthCompare: always) & merge dynamic casters (depthCompare: greater).
        const dynPass = beginNativeRenderPass(command, SCOPE_LOCAL_VSM_RASTER, {
          label: "LocalVSM/atlas_dynamic_overlay",
          colorAttachments: [],
          depthStencilAttachment: {
            view: vsmResources.atlasDepthView!,
            depthLoadOp: "load",
            depthStoreOp: "store",
          },
        });
        dynPass.setPipeline(flushScratchPipe);
        dynPass.setBindGroup(0, flushScratchBg);
        dynPass.drawIndirect(indirectArgsBuf, 64);

        dynPass.setPipeline(rasterDynBackPipe);
        dynPass.setBindGroup(0, dynBackG0);
        dynPass.setBindGroup(1, dynBackG1);
        dynPass.drawIndirect(indirectArgsBuf, 80);

        dynPass.setPipeline(rasterDynNonePipe);
        dynPass.setBindGroup(0, dynNoneG0);
        dynPass.setBindGroup(1, dynNoneG1);
        dynPass.drawIndirect(indirectArgsBuf, 96);

        for (const m of maskedDraws) {
          if (m.dynPipeline === null) continue;
          dynPass.setPipeline(m.dynPipeline);
          dynPass.setBindGroup(0, m.g0);
          dynPass.setBindGroup(1, m.g1);
          dynPass.setBindGroup(2, m.g2);
          dynPass.drawIndirect(indirectArgsBuf, 112);
        }
        dynPass.end();
      }
    });

    if (!clearedDirty) {
      const clearRenderPass = beginNativeRenderPass(command, SCOPE_LOCAL_VSM_RASTER, {
        label: "LocalVSM/atlas_clear_only",
        colorAttachments: [],
        depthStencilAttachment: {
          view: vsmResources.atlasDepthView,
          depthLoadOp: "load",
          depthStoreOp: "store",
        },
      });
      clearRenderPass.setPipeline(clearAtlasPipe);
      clearRenderPass.setBindGroup(0, clearBg);
      clearRenderPass.drawIndirect(indirectArgsBuf, 0);
      clearRenderPass.end();
    }

    if (compPoolCount > 0) {
      // Free composite slots on vacated or pure-static pages and revert their descriptors to static slots.
      const finPass = beginNativeComputePass(command, SCOPE_LOCAL_VSM_RASTER, {
        label: "LocalVSM/finalize_dynamic_overlay",
      });
      finPass.setPipeline(finalizeOverlayPipe);
      finPass.setBindGroup(
        0,
        makeAllocGroup(finalizeOverlayPipe, "LocalVSM/finalize_overlay", [0, 3, 4, 7, 8])
      );
      finPass.dispatchWorkgroups(Math.max(1, Math.ceil(Math.min(dirtyBudget, 1024) / 64)));
      finPass.end();
    }

    // Final qualification after the complete producer, not at allocation.
    const qualifyPass = beginNativeComputePass(command, SCOPE_LOCAL_VSM_RASTER, { label: "LocalVSM/qualify_current_demand" });
    const rejectPipe = this.rejectOverflowedDirtyPipeline!.requirePrepared();
    qualifyPass.setPipeline(rejectPipe);
    qualifyPass.setBindGroup(0, makeAllocGroup(rejectPipe, "LocalVSM/reject_overflow", [0, 2, 3, 4, 7, 11]));
    qualifyPass.dispatchWorkgroups(Math.ceil(localSlotCount / 64));
    if (maskedUnprepared) {
      const rejectMaskedPipe = this.rejectUnpreparedMaskedDirtyPipeline!.requirePrepared();
      qualifyPass.setPipeline(rejectMaskedPipe);
      qualifyPass.setBindGroup(0, makeAllocGroup(rejectMaskedPipe, "LocalVSM/reject_masked_unprepared", [0, 2, 3, 4, 7, 11]));
      qualifyPass.dispatchWorkgroups(Math.ceil(localSlotCount / 64));
    }
    const qualifyPipe = this.qualifyCurrentDemandPipeline!.requirePrepared();
    qualifyPass.setPipeline(qualifyPipe);
    qualifyPass.setBindGroup(0, makeAllocGroup(qualifyPipe, "LocalVSM/qualify_current_demand", [0, 1, 2, 3, 4, 5, 11]));
    qualifyPass.dispatchWorkgroups(Math.ceil(totalWords / 64));
    qualifyPass.end();

    // 5. Publish compact headers + face projections + 4-byte descriptors into FinalPixel lighting_directory
    this.publishLightingDirectory(command, inputs);

    // Only caster snapshot commits track the completed command. Actual receiver
    // demand is current-frame GPU work, not a stable-frame CPU estimate.
    const staticSceneVersion = plan.staticSceneVersion;
    const streamingContentRevision = inputs.streamingContentRevision ?? 0;
    const committedSceneEpoch = inputs.scene.resourceEpoch;
    const committedSnapshotsReady = !revertDynamic && highWaterCount > 0;
    command.onFinished.addOne(() => {
      if (this.destroyed) {
        return;
      }
      if (committedSnapshotsReady) {
        this.casterSnapshotsValid = true;
        this.casterSnapshotEpoch = committedSceneEpoch;
        this.committedCasterVersion = staticSceneVersion;
      } else if (revertDynamic) {
        this.casterSnapshotsValid = false;
      }
      this.committedStreamingContentRevision = streamingContentRevision;
    });
  }

  private destroyMaskedPipelines(command?: GPUCommandContext): void {
    for (const entry of this.maskedPipelines.values()) {
      if (command) {
        command.destroyAfterGpuDone(entry.frameInputsBuffer);
      } else {
        entry.frameInputsBuffer.destroy();
      }
    }
    this.maskedPipelines.clear();
    this.maskedPublication = null;
  }

  releaseForRuntime(runtime: GpuRenderWorldRuntime, command: GPUCommandContext): void {
    this.casterSnapshotsValid = false;
    this.casterSnapshotEpoch = -1;
    this.committedCasterVersion = -1;
    this.bindGroups.clear();
    this.destroyMaskedPipelines(command);
    for (const [camera, state] of this.geometryStates) {
      if (state.execution.runtime.instanceHandle !== runtime.instanceHandle) {
        continue;
      }
      this.geometryStates.delete(camera);
      command.destroyAfterGpuDone({ destroy: () => state.execution.destroy() });
    }
  }

  releaseForIdle(command?: GPUCommandContext): void {
    this.casterSnapshotsValid = false;
    this.casterSnapshotEpoch = -1;
    this.committedCasterVersion = -1;
    this.bindGroups.clear();
    this.destroyMaskedPipelines(command);
    for (const [camera, state] of this.geometryStates) {
      this.geometryStates.delete(camera);
      if (command) {
        command.destroyAfterGpuDone({ destroy: () => state.execution.destroy() });
      } else {
        state.execution.destroy();
      }
    }
    this.resources.releaseBuffers();
  }

  destroy(): void {
    this.destroyed = true;
    this.casterSnapshotsValid = false;
    this.casterSnapshotEpoch = -1;
    this.committedCasterVersion = -1;
    this.bindGroups.clear();
    this.destroyMaskedPipelines();
    for (const state of this.geometryStates.values()) {
      state.execution.destroy();
    }
    this.geometryStates.clear();
    this.resources.destroy();
  }
}

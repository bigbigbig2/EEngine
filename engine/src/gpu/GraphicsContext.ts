/**
 * GraphicsContext：负责 GPU 资源、数据上传或 GPU 驱动渲染基础设施。
 */

import { GPUTextureManager } from "./GPUTextureManager.js";
import { GPUSamplerCache } from "./GPUSamplerCache.js";
import { GPUBufferAllocator, GPUNativeBufferAllocator } from "./GPUBufferAllocator.js";
import { GPUTextureAllocator } from "./GPUTextureAllocator.js";
import { GPUStagingBufferAllocator } from "./GPUStagingBufferAllocator.js";
import { GPUCollectionLimits } from "./GPUCollectionLimits.js";
import { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import {
  BindGroupCache,
  ComputePipelineCache,
  PipelineLayoutCache,
  RenderPipelineCache,
  ShaderModuleCache,
  type PipelineCacheObserver,
  type CachedComputePipelineDescriptor,
  type CachedPipelineLayoutDescriptor,
  type CachedRenderPipelineDescriptor
} from "./GPUDescriptorCaches.js";
import { GPUBufferWrapper } from "./GPUBufferWrapper.js";
import { RendererInstrumentation } from "../devtools/RendererInstrumentation.js";
import { PipelineCompilationQueue } from "./PipelineCompilationQueue.js";
import type { RendererDiagnosticExperiment } from "../render/RendererConfig.js";
import { GpuAssetStore, type GpuAssetStoreOptions } from "./GpuAssetStore.js";
import { GpuScene } from "./GpuScene.js";
import { GpuRenderWorld } from "./GpuRenderWorld.js";
import { GpuMaterialStore } from "./GpuMaterialStore.js";
import { AppearanceProgramRegistry } from "./AppearanceProgramRegistry.js";
import { AppearanceStaticResidency } from "./AppearanceStaticResidency.js";
import {
  FrameInstanceTransforms,
  DEFAULT_FRAME_INSTANCE_MAX_BYTES
} from "../render/FrameInstanceTransforms.js";
import { FrameGeometryVertices } from "../render/FrameGeometryVertices.js";
import { FrameGeometryArena } from "../render/FrameGeometryArena.js";
import { TemporalOcclusionWork } from "../render/TemporalOcclusionWork.js";
import { TextureResidency } from "./TextureResidency.js";
import { ImageTextureTranscoder, type ImageKernelSource } from "./ImageTextureTranscoder.js";
import { geometryProductGpuBudgetEvidence } from "./GeometryProductGpuBudget.js";
import type { VirtualTextureSettings } from "./VirtualTextureAbi.js";
import { GPU_MATERIAL_VISIBILITY_RECORD_STRIDE } from "./GpuMaterialVisibilityAbi.js";
import { ResourceAccounting, type ResourceAccountingSnapshot } from "./ResourceAccounting.js";

export interface GraphicsMemoryEvidence {
  readonly schemaVersion: 1;
  /** Registered buffer bytes and estimated texture footprints, including effect
   * owners and retiring generations. Not driver allocations or VRAM residency. */
  readonly accounting: ResourceAccountingSnapshot;
  readonly allocatedBytes: number;
  readonly residentLogicalBytes: number;
  readonly transientPoolBytes: number;
  readonly retiringBytes: number;
  readonly reclaimableBytes: number;
  readonly fragmentationBytes: number;
  readonly owners: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly limitations: readonly string[];
}
export interface GraphicsOwnerCreationEvidence {
  readonly schemaVersion: 2;
  readonly renderWorld: Readonly<{
    readonly assetStoreCreated: boolean;
    readonly instanceTableCreated: boolean;
    readonly sceneRegistryCreated: boolean;
    readonly materialStoreCreated: boolean;
    readonly textureResidencyCreated: boolean;
    readonly baseTextureBankCreated: boolean;
    readonly highResolutionTextureBankCreated: boolean;
  }>;
}

export class GraphicsContext {
  readonly isGraphicsContext = true;
  readonly device: GPUDevice;
  private readonly collectionLimitsValue: GPUCollectionLimits;
  readonly buffer_allocator_main: GPUBufferAllocator;
  readonly buffer_allocator_native: GPUNativeBufferAllocator;
  readonly buffer_allocator_staging: GPUStagingBufferAllocator;
  readonly allocator_textures: GPUTextureAllocator;
  readonly textures: GPUTextureManager;
  readonly shader_modules: ShaderModuleCache;
  readonly pipeline_layouts: PipelineLayoutCache;
  readonly bind_groups: BindGroupCache;
  readonly render_pipelines: RenderPipelineCache;
  readonly compute_pipelines: ComputePipelineCache;
  readonly samplers: GPUSamplerCache;
  readonly instrumentation: RendererInstrumentation;
  readonly resource_accounting = new ResourceAccounting();
  private assetStoreValue: GpuAssetStore | undefined;
  private gpuSceneValue: GpuScene | undefined;
  private renderWorldValue: GpuRenderWorld | undefined;
  private materialStoreValue: GpuMaterialStore | undefined;
  private appearanceProgramsValue: AppearanceProgramRegistry | undefined;
  private appearanceStaticValue: AppearanceStaticResidency | undefined;
  private frameInstancesValue: FrameInstanceTransforms | undefined;
  private frameVerticesValue: FrameGeometryVertices | undefined;
  private frameGeometryArenaValue: FrameGeometryArena | undefined;
  private currentHzbRecheckValue: TemporalOcclusionWork | undefined;
  private textureResidencyValue: TextureResidency | undefined;
  private imageTranscoderValue: Promise<ImageTextureTranscoder> | undefined;
  private imageTranscoderResolved: ImageTextureTranscoder | undefined;
  private readonly assetStoreOptions: Readonly<GpuAssetStoreOptions>;
  private timerIncrementValue = 0;
  private destroyed = false;

  constructor(
    device: GPUDevice,
    instrumentation = new RendererInstrumentation(),
    assetStoreOptions: Readonly<GpuAssetStoreOptions> = {},
    private readonly frameGeometryOwnerMaxBytes?: number,
    private readonly virtualTextureSettings?: Partial<VirtualTextureSettings>,
    private readonly imageKernelSource?: ImageKernelSource,
    readonly diagnosticExperiment: RendererDiagnosticExperiment = {}
  ) {
    this.device = device;
    this.instrumentation = instrumentation;
    this.assetStoreOptions = assetStoreOptions;
    instrumentation.attach(device, this.resource_accounting);
    PipelineCompilationQueue.forDevice(device).diagnostics = instrumentation.runtime;
    this.collectionLimitsValue = new GPUCollectionLimits(device);
    this.buffer_allocator_main = new GPUBufferAllocator(device, this.resource_accounting);
    this.buffer_allocator_native = new GPUNativeBufferAllocator(device);
    this.buffer_allocator_staging = new GPUStagingBufferAllocator(device, this.resource_accounting);
    this.allocator_textures = new GPUTextureAllocator(device, this.resource_accounting);
    this.shader_modules = new ShaderModuleCache(device);
    this.pipeline_layouts = new PipelineLayoutCache(device);
    this.bind_groups = new BindGroupCache(device, this.pipeline_layouts);
    this.render_pipelines = new RenderPipelineCache(
      device,
      this.pipeline_layouts,
      this.shader_modules,
      undefined
    );
    this.compute_pipelines = new ComputePipelineCache(
      device,
      this.pipeline_layouts,
      this.shader_modules,
      undefined
    );
    this.textures = new GPUTextureManager(this);
    this.samplers = new GPUSamplerCache(device);
  }

  get timer_increment(): number {
    return this.timerIncrementValue;
  }

  get collection_limits(): GPUCollectionLimits {
    return this.collectionLimitsValue;
  }

  increment_time(): void {
    this.timerIncrementValue++;
    this.buffer_allocator_main.increment_time();
  }

  setPipelineBindings(
    pass: GPURenderPassEncoder | GPUComputePassEncoder,
    pipeline: CachedRenderPipelineDescriptor | CachedComputePipelineDescriptor,
    bindings: readonly (readonly GPUBindingResource[])[]
  ): void {
    const layouts: CachedPipelineLayoutDescriptor["bindGroupLayouts"] = pipeline.layout.bindGroupLayouts;
    for (let groupIndex = 0; groupIndex < bindings.length; groupIndex++) {
      const entries = bindings[groupIndex];
      const layout = layouts[groupIndex];
      if (entries === undefined || layout === undefined) continue;
      const group = this.bind_groups.obtain({ layout, entries });
      pass.setBindGroup(groupIndex, group);
    }
  }

  createBuffer(descriptor: GPUBufferDescriptor): GPUBufferWrapper {
    const buffer = this.device.createBuffer(descriptor);
    const accounting = this.resource_accounting.created({
      kind: "buffer",
      owner: descriptor.label?.split("/", 1)[0] || "graphics",
      bytes: descriptor.size,
      label: descriptor.label
    });
    return GPUBufferWrapper.from(descriptor, buffer, () => {
      this.resource_accounting.destroyed(accounting);
    });
  }

  profilingResourceSnapshot(): ResourceAccountingSnapshot {
    return this.resource_accounting.snapshot();
  }

  /** Monotonic owner-creation evidence used by architecture and browser gates. */
  ownerCreationEvidence(): GraphicsOwnerCreationEvidence {
    const textureResidency = this.textureResidencyValue?.evidence();
    return Object.freeze({
      schemaVersion: 2,
      renderWorld: Object.freeze({
        assetStoreCreated: this.assetStoreValue !== undefined,
        instanceTableCreated: this.gpuSceneValue !== undefined,
        sceneRegistryCreated: this.renderWorldValue !== undefined,
        materialStoreCreated: this.materialStoreValue !== undefined,
        textureResidencyCreated: this.textureResidencyValue !== undefined,
        baseTextureBankCreated: this.textureResidencyValue !== undefined,
        highResolutionTextureBankCreated: textureResidency?.highResolutionArrayAllocated ?? false
      })
    });
  }

  /** Lazily creates the package residency owner. */
  get assets(): GpuAssetStore {
    this.assetStoreValue ??= new GpuAssetStore(this.device, this.resource_accounting, this.assetStoreOptions);
    return this.assetStoreValue;
  }

  get assets_if_created(): GpuAssetStore | undefined {
    return this.assetStoreValue;
  }

  /** Lazily creates the compact Instance table. */
  get gpu_scene(): GpuScene {
    this.gpuSceneValue ??= new GpuScene(this.device, this.assets, this.resource_accounting);
    return this.gpuSceneValue;
  }

  get gpu_scene_if_created(): GpuScene | undefined {
    return this.gpuSceneValue;
  }

  /** Lazily creates the authoritative Scene → GPU Render World owner. */
  get render_world(): GpuRenderWorld {
    this.renderWorldValue ??= new GpuRenderWorld(this);
    return this.renderWorldValue;
  }

  get render_world_if_created(): GpuRenderWorld | undefined {
    return this.renderWorldValue;
  }

  /** Lazily creates the stable MaterialRecord owner. */
  get material_store(): GpuMaterialStore {
    this.materialStoreValue ??= new GpuMaterialStore(this.device);
    return this.materialStoreValue;
  }

  /** Publication-time async PSOs; never requested from the frame draw path. */
  get appearance_programs(): AppearanceProgramRegistry {
    this.appearanceProgramsValue ??= new AppearanceProgramRegistry(this.device);
    return this.appearanceProgramsValue;
  }

  get appearance_static(): AppearanceStaticResidency {
    this.appearanceStaticValue ??= new AppearanceStaticResidency(
      this.device,
      this.appearance_programs,
      undefined,
      this.resource_accounting
    );
    return this.appearanceStaticValue;
  }

  get frame_instances(): FrameInstanceTransforms {
    this.frameInstancesValue ??= new FrameInstanceTransforms(
      this.device,
      this.resource_accounting,
      false,
      Math.max(
        DEFAULT_FRAME_INSTANCE_MAX_BYTES,
        Math.min(2 * 1024 * 1024 * 1024, Number(this.device.limits.maxBufferSize) * 2)
      )
    );
    return this.frameInstancesValue;
  }

  get frame_vertices(): FrameGeometryVertices {
    this.frameVerticesValue ??= new FrameGeometryVertices(this.device, this.resource_accounting);
    return this.frameVerticesValue;
  }

  get frame_geometry_arena(): FrameGeometryArena {
    this.frameGeometryArenaValue ??= new FrameGeometryArena(
      this.device,
      this.resource_accounting,
      this.frameGeometryOwnerMaxBytes
    );
    return this.frameGeometryArenaValue;
  }

  /** Stable canonical Surface field owner. Admission is GPU/FrameGraph driven;
   * this getter only creates the bounded resident storage. */
  get current_hzb_recheck(): TemporalOcclusionWork {
    this.currentHzbRecheckValue ??= new TemporalOcclusionWork(this.device, this.resource_accounting);
    return this.currentHzbRecheckValue;
  }

  get material_store_if_created(): GpuMaterialStore | undefined {
    return this.materialStoreValue;
  }

  /** Lazily creates the independent texture residency owner. */
  get texture_residency(): TextureResidency {
    this.textureResidencyValue ??= new TextureResidency(this, this.virtualTextureSettings);
    return this.textureResidencyValue;
  }

  get texture_residency_if_created(): TextureResidency | undefined {
    return this.textureResidencyValue;
  }

  prepareImageTranscoder(): Promise<ImageTextureTranscoder> {
    if (!this.imageKernelSource) {
      return Promise.reject(
        new Error("Image texture encoding requires explicitly scoped pinned Spark kernels")
      );
    }
    if (!this.imageTranscoderValue) {
      const pending = ImageTextureTranscoder.create(this.device, this.imageKernelSource).then(
        (transcoder) => {
          this.imageTranscoderResolved = transcoder;
          if (this.destroyed) {
            transcoder.dispose();
            throw new Error("Image encoder initialization outlived GraphicsContext");
          }
          return transcoder;
        }
      );
      this.imageTranscoderValue = pending;
      void pending.catch(() => {
        if (this.imageTranscoderValue === pending) this.imageTranscoderValue = undefined;
      });
    }
    return this.imageTranscoderValue;
  }

  async initialize(): Promise<void> {
    // Renderer owners prepare their resources on actual demand. The optional
    // exported static asset catalog is not a dependency of this device owner.
  }

  encodeFrameMaintenance(command: GPUCommandContext, sampleCollectionLimits = false): void {
    this.textures.update(command);
    this.bind_groups.update();
    this.increment_time();
    this.allocator_textures.update();
    if (sampleCollectionLimits) {
      void this.collectionLimitsValue.update(command, this.buffer_allocator_main).catch((error: unknown) => {
        if (!command.isAborted && !this.destroyed) {
          console.error("Collection limit readback failed", error);
        }
      });
    }
    this.buffer_allocator_main.update();
  }

  /** Reclaim completed frame scratch before an extent transition allocates
   * replacements. No submit/wait/readback, histories and active leases untouched. */
  discardCompletedFrameScratch(): void {
    this.allocator_textures.discardCompletedCache();
    this.buffer_allocator_main.discardCompletedCache();
  }

  /** Explicit one-shot maintenance for tools that do not own a render frame. */
  update(): void {
    const command = GPUCommandContext.create(this, "GraphicsContext/one-shot-maintenance");
    this.encodeFrameMaintenance(command, false);
    command.finish();
  }

  get gpu_memory_usage(): number {
    return (
      geometryProductGpuBudgetEvidence(this.device).totalBytes +
      (this.assetStoreValue?.evidence().allocatedBytes ?? 0) +
      (this.gpuSceneValue?.evidence().allocatedBytes ?? 0) +
      (this.renderWorldValue?.evidence().flatWorkBytes ?? 0) +
      (this.renderWorldValue?.appearanceMemoryEvidence().allocatedBytes ?? 0) +
      (this.appearanceStaticValue?.evidence().allocatedBytes ?? 0) +
      (this.frameInstancesValue?.allocatedBytes ?? 0) +
      (this.frameVerticesValue?.allocatedBytes ?? 0) +
      (this.frameGeometryArenaValue?.allocatedBytes ?? 0) +
      (this.currentHzbRecheckValue?.allocatedBytes ?? 0) +
      (this.materialStoreValue?.evidence().allocatedBytes ?? 0) +
      (this.textureResidencyValue?.evidence().allocatedBytes ?? 0) +
      (this.textureResidencyValue?.virtualTextures?.evidence().allocatedBytes ?? 0) +
      this.imageEncodingAllocatedBytes() +
      this.buffer_allocator_main.gpu_memory_usage +
      this.buffer_allocator_staging.gpu_memory_usage +
      this.allocator_textures.gpu_memory_usage +
      this.textures.gpu_memory_usage +
      this.nativeSurfaceAllocatedBytes() +
      this.localLightAllocatedBytes() +
      this.finalPixelLightingAllocatedBytes()
    );
  }

  /** Native scratch uses raw WebGPU resources, not the shared allocators above.
   * Publication/Product storage is already counted by RenderWorld; do not add it twice. */
  private nativeSurfaceAllocatedBytes(): number {
    const owners = this.resource_accounting.snapshot().owners;
    let bytes = 0;
    for (const owner of [
      "NativeSurface",
      "NativeExecutionBins",
      "NativeVisibilityPass",
      "NativeRasterWorkPartitions"
    ]) {
      bytes += (owners[owner]?.buffer ?? 0) + (owners[owner]?.texture ?? 0);
    }
    return bytes;
  }

  private imageEncodingAllocatedBytes(): number {
    const encoding = this.imageTranscoderResolved?.evidence();
    return (encoding?.rgbaBytes ?? 0) + (encoding?.scratchBytes ?? 0);
  }

  private localLightAllocatedBytes(): number {
    return this.resource_accounting.snapshot().owners.LocalLightWork?.buffer ?? 0;
  }

  private finalPixelLightingAllocatedBytes(): number {
    return this.resource_accounting.snapshot().owners.FinalPixelLighting?.buffer ?? 0;
  }

  /** Internal observability seam used by renderer evidence; it owns no resources. */
  memoryEvidence(): GraphicsMemoryEvidence {
    const assets = this.assetStoreValue?.evidence();
    const scene = this.gpuSceneValue?.evidence();
    const materials = this.materialStoreValue?.evidence();
    const appearance = this.renderWorldValue?.appearanceMemoryEvidence();
    const staticAppearance = this.appearanceStaticValue?.evidence();
    const textureResidency = this.textureResidencyValue?.evidence();
    const virtualTextures = textureResidency?.virtual;
    const geometryProducts = geometryProductGpuBudgetEvidence(this.device);
    const buffers = this.buffer_allocator_main.evidence();
    const textures = this.allocator_textures.evidence();
    const residentMaterialBytes =
      materials === undefined
        ? 0
        : materials.residentMaterialSlotCount * GPU_MATERIAL_VISIBILITY_RECORD_STRIDE +
          (textureResidency?.logicalResidentBytes ?? 0);
    const retiringMaterialBytes =
      materials === undefined
        ? 0
        : materials.retiringMaterialSlotCount * GPU_MATERIAL_VISIBILITY_RECORD_STRIDE +
          (textureResidency?.retiringTextureBytes ?? 0);
    const longLivedAllocatedBytes =
      (assets?.allocatedBytes ?? 0) +
      (scene?.allocatedBytes ?? 0) +
      (appearance?.allocatedBytes ?? 0) +
      (staticAppearance?.allocatedBytes ?? 0) +
      (materials?.allocatedBytes ?? 0) +
      (textureResidency?.allocatedBytes ?? 0) +
      (virtualTextures?.allocatedBytes ?? 0) +
      0;
    const residentLogicalBytes =
      (assets?.residentBytes ?? 0) +
      (scene?.residentBytes ?? 0) +
      (appearance?.residentBytes ?? 0) +
      (staticAppearance?.residentBytes ?? 0) +
      residentMaterialBytes +
      (virtualTextures?.residentBytes ?? 0);
    const retiringBytes =
      (assets?.retiringBytes ?? 0) +
      (scene?.retiringBytes ?? 0) +
      (appearance?.retiringBytes ?? 0) +
      (staticAppearance?.retiringBytes ?? 0) +
      retiringMaterialBytes;
    const reclaimableBytes =
      (assets?.reclaimableBytes ?? 0) +
      (scene?.reclaimableBytes ?? 0) +
      buffers.cachedBytes +
      textures.cachedBytes;
    const transientPoolBytes =
      this.imageEncodingAllocatedBytes() +
      buffers.allocatedBytes +
      textures.allocatedBytes +
      (this.frameInstancesValue?.allocatedBytes ?? 0) +
      (this.frameVerticesValue?.allocatedBytes ?? 0) +
      (this.frameGeometryArenaValue?.allocatedBytes ?? 0) +
      (this.currentHzbRecheckValue?.allocatedBytes ?? 0);
    const fragmentationBytes = Math.max(
      0,
      longLivedAllocatedBytes -
        residentLogicalBytes -
        retiringBytes -
        (appearance?.stagingBytes ?? 0) -
        (staticAppearance?.stagingBytes ?? 0)
    );
    return Object.freeze({
      schemaVersion: 1,
      accounting: this.resource_accounting.snapshot(),
      allocatedBytes: this.gpu_memory_usage,
      residentLogicalBytes,
      transientPoolBytes,
      retiringBytes,
      reclaimableBytes,
      fragmentationBytes,
      owners: Object.freeze({
        geometryProducts: Object.freeze({
          allocatedBytes: geometryProducts.totalBytes,
          pageCapacityBytes: geometryProducts.allocatedBytes,
          metadataCapacityBytes: geometryProducts.metadataBytes
        }),
        nativeSurfaceScratch: Object.freeze({ allocatedBytes: this.nativeSurfaceAllocatedBytes() }),
        imageEncoding: Object.freeze({
          allocatedBytes: this.imageEncodingAllocatedBytes(),
          rgbaBytes: this.imageTranscoderResolved?.evidence().rgbaBytes ?? 0,
          scratchBytes: this.imageTranscoderResolved?.evidence().scratchBytes ?? 0
        }),
        localLightWork: Object.freeze({ allocatedBytes: this.localLightAllocatedBytes() }),
        finalPixelLighting: Object.freeze({ allocatedBytes: this.finalPixelLightingAllocatedBytes() }),
        appearance: Object.freeze({ ...appearance }),
        staticAppearance: Object.freeze({ ...staticAppearance }),
        frameInstances: Object.freeze({ allocatedBytes: this.frameInstancesValue?.allocatedBytes ?? 0 }),
        frameVertices: Object.freeze({ allocatedBytes: this.frameVerticesValue?.allocatedBytes ?? 0 }),
        frameGeometry: Object.freeze({ allocatedBytes: this.frameGeometryArenaValue?.allocatedBytes ?? 0 }),
        currentHzbRecheck: Object.freeze({
          allocatedBytes: this.currentHzbRecheckValue?.allocatedBytes ?? 0
        }),
        assets: Object.freeze({
          allocatedBytes: assets?.allocatedBytes ?? 0,
          residentBytes: assets?.residentBytes ?? 0,
          retiringBytes: assets?.retiringBytes ?? 0,
          reclaimableBytes: assets?.reclaimableBytes ?? 0
        }),
        scene: Object.freeze({
          allocatedBytes: scene?.allocatedBytes ?? 0,
          residentBytes: scene?.residentBytes ?? 0,
          retiringBytes: scene?.retiringBytes ?? 0,
          reclaimableBytes: scene?.reclaimableBytes ?? 0
        }),
        materials: Object.freeze({
          allocatedBytes: (materials?.allocatedBytes ?? 0) + (textureResidency?.physicalAllocatedBytes ?? 0),
          residentLogicalBytes: residentMaterialBytes,
          retiringBytes: retiringMaterialBytes,
          residentTextures: textureResidency?.residentTextureCount ?? 0,
          allocatedPeakBytes: textureResidency?.allocatedPeakBytes ?? 0,
          allocatedBankCount: textureResidency?.segmentCount ?? 0
        }),
        virtualTextures: Object.freeze({
          allocatedBytes: virtualTextures?.allocatedBytes ?? 0,
          residentBytes: virtualTextures?.residentBytes ?? 0,
          pinnedBytes: virtualTextures?.pinnedBytes ?? 0,
          stagingBytes: virtualTextures?.stagingBytes ?? 0,
          routeBytes: virtualTextures?.routeBytes ?? 0
        }),
        transientBuffers: Object.freeze({ ...buffers }),
        transientTextures: Object.freeze({ ...textures })
      }),
      limitations: Object.freeze([
        "allocatedBytes is the legacy GraphicsContext owner subtotal, not the complete renderer; accounting includes registered effect owners and retiring generations",
        "accounting texture bytes are estimated footprints; neither number includes driver heaps, residency, pipelines or unregistered external targets",
        "fragmentationBytes covers capacity slack in asset, scene and material tables",
        "transientPoolBytes reports shared allocator allocation after graph execution",
        "non-table persistent textures are included in allocatedBytes but not residentLogicalBytes",
        "geometryProducts counts shared device heaps once; its capacity is not authored resident payload or table fragmentation"
      ])
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.instrumentation.destroy();
    this.renderWorldValue?.destroy();
    this.renderWorldValue = undefined;
    this.frameInstancesValue?.destroy();
    this.frameInstancesValue = undefined;
    this.frameVerticesValue?.destroy();
    this.frameVerticesValue = undefined;
    this.currentHzbRecheckValue?.destroy();
    this.currentHzbRecheckValue = undefined;
    this.frameGeometryArenaValue?.destroy();
    this.frameGeometryArenaValue = undefined;
    this.appearanceProgramsValue?.destroy();
    this.appearanceProgramsValue = undefined;
    this.appearanceStaticValue?.destroy();
    this.appearanceStaticValue = undefined;
    this.materialStoreValue?.destroy();
    this.materialStoreValue = undefined;
    this.textureResidencyValue?.destroy();
    void this.imageTranscoderValue?.then(
      (transcoder) => transcoder.dispose(),
      () => undefined
    );
    this.textureResidencyValue = undefined;
    this.gpuSceneValue?.destroy();
    this.gpuSceneValue = undefined;
    this.assetStoreValue?.destroy();
    this.assetStoreValue = undefined;
    this.buffer_allocator_main.destroy();
    this.buffer_allocator_native.destroy();
    this.buffer_allocator_staging.destroy();
    this.allocator_textures.destroy();
    this.textures.destroy();
    this.collectionLimitsValue.destroy();
  }
}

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
import { GPU_INDEXED_RECORD_UPLOAD_PIPELINE } from "./GPUIndexedRecordTable.js";
import { RendererInstrumentation } from "../devtools/RendererInstrumentation.js";
import { PipelineCompilationQueue } from "./PipelineCompilationQueue.js";
import type { RendererDiagnosticExperiment } from "../render/RendererConfig.js";
import { GpuAssetStore, type GpuAssetStoreOptions } from "./GpuAssetStore.js";
import { GpuScene } from "./GpuScene.js";
import { GpuRenderWorld } from "./GpuRenderWorld.js";
import { GpuMaterialStore } from "./GpuMaterialStore.js";
import { AppearanceProgramRegistry } from "./AppearanceProgramRegistry.js";
import { AppearanceStaticResidency } from "./AppearanceStaticResidency.js";
import { TextureResidency } from "./TextureResidency.js";
import { ImageTextureTranscoder, type ImageKernelSource } from "./ImageTextureTranscoder.js";
import { geometryProductGpuBudgetEvidence } from "./GeometryProductGpuBudget.js";
import type { VirtualTextureSettings } from "./VirtualTextureAbi.js";
import { GPU_MATERIAL_VISIBILITY_RECORD_STRIDE } from "./GpuMaterialVisibilityAbi.js";
import { ResourceAccounting, type ResourceAccountingSnapshot } from "./ResourceAccounting.js";
import { GpuVramGovernor, type GpuVramGovernorEvidence, type GpuVramGovernorOptions } from "./GpuVramGovernor.js";
import { FoliageNoise } from "../render/foliage/FoliageNoise.js";
import { GlobalWindField } from "../render/foliage/GlobalWindField.js";
import { OctahedralImpostorAtlas } from "../render/foliage/OctahedralImpostorAtlas.js";
import { foliageSettings, type FoliageSettings } from "../render/foliage/FoliageSettings.js";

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
  readonly vramGovernor: GpuVramGovernorEvidence;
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
  readonly vram_governor: GpuVramGovernor;
  readonly foliage: Readonly<FoliageSettings>;
  readonly foliageNoise: FoliageNoise;
  readonly globalWind: GlobalWindField;
  private readonly sceneWindFields = new Map<object,GlobalWindField>();
  readonly impostorAtlas: OctahedralImpostorAtlas;
  private assetStoreValue: GpuAssetStore | undefined;
  private gpuSceneValue: GpuScene | undefined;
  private renderWorldValue: GpuRenderWorld | undefined;
  private materialStoreValue: GpuMaterialStore | undefined;
  private appearanceProgramsValue: AppearanceProgramRegistry | undefined;
  private appearanceStaticValue: AppearanceStaticResidency | undefined;
  private textureResidencyValue: TextureResidency | undefined;
  private imageTranscoderValue: Promise<ImageTextureTranscoder> | undefined;
  private imageTranscoderResolved: ImageTextureTranscoder | undefined;
  private readonly assetStoreOptions: Readonly<GpuAssetStoreOptions>;
  private readonly pendingFrameUploads: Array<(command: GPUCommandContext) => void> = [];
  private timerIncrementValue = 0;
  private destroyed = false;

  constructor(
    device: GPUDevice,
    instrumentation = new RendererInstrumentation(),
    assetStoreOptions: Readonly<GpuAssetStoreOptions> = {},
    private readonly frameGeometryOwnerMaxBytes?: number,
    private readonly virtualTextureSettings?: Partial<VirtualTextureSettings>,
    private readonly imageKernelSource?: ImageKernelSource,
    readonly diagnosticExperiment: RendererDiagnosticExperiment = {},
    foliage?: Partial<FoliageSettings>,
    vramGovernor?: GpuVramGovernorOptions
  ) {
    this.device = device;
    this.vram_governor = new GpuVramGovernor(this.resource_accounting, vramGovernor);
    this.foliage = foliageSettings(foliage);
    this.foliageNoise = new FoliageNoise(device, this.resource_accounting);
    this.globalWind = new GlobalWindField(device, this.resource_accounting);
    this.impostorAtlas = new OctahedralImpostorAtlas(device, this.resource_accounting);
    this.instrumentation = instrumentation;
    this.assetStoreOptions = assetStoreOptions;
    instrumentation.attach(device, this.resource_accounting);
    PipelineCompilationQueue.forDevice(device).diagnostics = instrumentation.runtime;
    this.collectionLimitsValue = new GPUCollectionLimits(device);
    this.buffer_allocator_main = new GPUBufferAllocator(device, this.resource_accounting);
    this.buffer_allocator_native = new GPUNativeBufferAllocator(device, this.resource_accounting);
    this.buffer_allocator_staging = new GPUStagingBufferAllocator(device, this.resource_accounting);
    this.allocator_textures = new GPUTextureAllocator(device, this.resource_accounting);
    this.vram_governor.attachDefaultTargets({
      textureAllocator: this.allocator_textures,
      bufferAllocator: this.buffer_allocator_main
    });
    const notifySubmissionSettled = (): void => {
      this.vram_governor.notifyBudgetRecovery();
    };
    this.buffer_allocator_main.setSubmissionSettledListener(notifySubmissionSettled);
    this.allocator_textures.setSubmissionSettledListener(notifySubmissionSettled);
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
    if (typeof device.createComputePipelineAsync === "function") {
      void this.compute_pipelines.prepare(GPU_INDEXED_RECORD_UPLOAD_PIPELINE).catch(() => undefined);
    }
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

  private viewGeometryBytes = 0;
  reserveViewGeometry(bytes: number): () => void {
    if (this.viewGeometryBytes + bytes > (this.frameGeometryOwnerMaxBytes ?? 1024 * 1024 ** 2)) {
      throw new RangeError("All active and retiring View geometry exceeds its device-owner budget");
    }
    this.viewGeometryBytes += bytes;
    let live = true;
    return () => { if (live) { live = false; this.viewGeometryBytes -= bytes; } };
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

  /** True when built-in MIT DirectXTex `bc7-rgba` GPU encoding is hardware-supported on this device. */
  get can_encode_bc7_rgba(): boolean {
    if (
      !this.device.features.has("texture-compression-bc") ||
      !this.device.features.has("core-features-and-limits")
    ) {
      return false;
    }
    const limits = this.device.limits;
    return (
      limits.maxComputeInvocationsPerWorkgroup >= 64 &&
      limits.maxComputeWorkgroupSizeX >= 64 &&
      limits.maxComputeWorkgroupStorageSize >= 8192
    );
  }

  prepareImageTranscoder(): Promise<ImageTextureTranscoder> {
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

  /** Queues an upload task to execute inside the next coordinator frame submission.
   * If that frame aborts before submit, the task is restored in order for retry. */
  enqueueFrameUpload(task: (command: GPUCommandContext) => void): void {
    if (this.destroyed) {
      throw new Error("GraphicsContext is destroyed");
    }
    this.pendingFrameUploads.push(task);
  }

  encodeFrameMaintenance(command: GPUCommandContext, sampleCollectionLimits = false): void {
    if (this.pendingFrameUploads.length > 0) {
      const drained = this.pendingFrameUploads.splice(0, this.pendingFrameUploads.length);
      command.observeSubmission({
        submitted: () => {},
        aborted: () => {
          if (!this.destroyed) {
            this.pendingFrameUploads.unshift(...drained);
          }
        },
        failed: () => {}
      });
      for (const task of drained) {
        task(command);
      }
    }
    this.impostorAtlas.prepareFrame(command);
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

  /** Evict shared frame scratch at an extent transition. Submitted resources
   * retire behind their last fence; histories and encoding leases stay owned. */
  discardFrameScratch(): void {
    this.allocator_textures.discardCache();
    this.buffer_allocator_main.discardCache();
  }

  /** Explicit one-shot maintenance for tools that do not own a render frame. */
  update(): void {
    const command = GPUCommandContext.create(this, "GraphicsContext/one-shot-maintenance");
    this.encodeFrameMaintenance(command, false);
    command.finish();
  }

  /** Stable independent wind history for one real scene. Call only when the
   * scene has actual wind consumers; constructing the owner itself allocates
   * no textures, and immutable PSO prewarm is shared across scenes. */
  windFieldForScene(scene:object):GlobalWindField{
    if(this.destroyed)throw new Error("GraphicsContext is destroyed");
    let field=this.sceneWindFields.get(scene);
    if(field===undefined){
      field=new GlobalWindField(this.device,this.resource_accounting);
      this.sceneWindFields.set(scene,field);
    }
    return field;
  }

  sceneWindFieldIfCreated(scene:object):GlobalWindField|undefined{
    return this.sceneWindFields.get(scene);
  }

  /** Caller must wait for the last scene consumer's existing frame fence. */
  releaseSceneWind(scene:object):void{
    const field=this.sceneWindFields.get(scene);
    if(field===undefined)return;
    this.sceneWindFields.delete(scene);
    field.destroy();
  }

  private get sceneWindAllocatedBytes():number{
    let bytes=0;
    for(const field of this.sceneWindFields.values())bytes+=field.allocatedBytes;
    return bytes;
  }

  get gpu_memory_usage(): number {
    return (
      this.foliageNoise.allocatedBytes +
      this.globalWind.allocatedBytes +
      this.sceneWindAllocatedBytes +
      this.viewGeometryBytes +
      geometryProductGpuBudgetEvidence(this.device).totalBytes +
      (this.assetStoreValue?.evidence().allocatedBytes ?? 0) +
      (this.gpuSceneValue?.evidence().allocatedBytes ?? 0) +
      (this.renderWorldValue?.evidence().flatWorkBytes ?? 0) +
      (this.renderWorldValue?.appearanceMemoryEvidence().allocatedBytes ?? 0) +
      (this.appearanceStaticValue?.evidence().allocatedBytes ?? 0) +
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
      "NativeExecutionBins"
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
      buffers.reclaimableBytes +
      textures.reclaimableBytes;
    const transientPoolBytes =
      this.imageEncodingAllocatedBytes() +
      buffers.allocatedBytes +
      textures.allocatedBytes +
      this.viewGeometryBytes;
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
        viewGeometry: Object.freeze({ allocatedBytes: this.viewGeometryBytes }),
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
      vramGovernor: this.vram_governor.evidence(),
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
    this.foliageNoise.destroy();
    this.globalWind.destroy();
    for(const field of this.sceneWindFields.values())field.destroy();
    this.sceneWindFields.clear();
    this.impostorAtlas.destroy();
    this.instrumentation.destroy();
    this.renderWorldValue?.destroy();
    this.renderWorldValue = undefined;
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

import { beginNativeComputePass, beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import { PHYSICAL_ATMOSPHERE_UNIFORM_BYTES } from "../environment/PhysicalEnvironmentState.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { foliageWeatherLayoutEntry, FOLIAGE_WEATHER_UNIFORM_BINDING } from "../../shaders/foliage/foliage_weather.js";
import { foliageWindConsumerLayoutEntries } from "../../shaders/foliage/foliage_wind.js";
import {
  GROUND_COVER_HIGH_INDEX_COUNT,
  GROUND_COVER_HIGH_SEGMENTS,
  GROUND_COVER_INDIRECT_BYTES,
  GROUND_COVER_INSTANCE_BYTES,
  GROUND_COVER_LAYER_STRIDE_BYTES,
  GROUND_COVER_LOW_INDEX_COUNT,
  GROUND_COVER_LOW_SEGMENTS,
  GROUND_COVER_MESH_INDIRECT_BYTES,
  GROUND_COVER_MESH_SLOT_CAPACITY,
  GROUND_COVER_MESH_VERTEX_STRIDE,
  GROUND_COVER_SCATTER_UNIFORM_STRIDE,
  GROUND_COVER_VIEW_EXPOSURE_OFFSET,
  GROUND_COVER_VIEW_UNIFORM_BYTES,
  GROUND_COVER_SCATTER_WGSL,
  buildBladeIndicesCpu,
  computeGroundCoverLodBucketsCpu,
  groundCoverMeshPrepassWgsl,
  groundCoverMeshShadeWgsl,
  groundCoverShadeWgsl,
  groundCoverVisibilityWgsl
} from "../../shaders/foliage/ground_cover.js";
import type { GlobalWindBindings } from "./GlobalWindField.js";
import {
  DEFAULT_GROUND_COVER_MAX_INSTANCES,
  MAX_GROUND_COVER_INSTANCES,
  MAX_GROUND_COVER_LAYERS,
  MAX_MESH_GROUND_COVER_LAYERS,
  buildCoveragePreservingMipChain,
  type GroundCoverLayer,
  type GroundCoverMeshPrototype,
  type GroundCoverSurface
} from "./GroundCover.js";

const SCOPE_GROUND_COVER_SCATTER = 332;
const SCOPE_GROUND_COVER_VISIBILITY = 333;
const SCOPE_GROUND_COVER_SHADE = 335;

export interface GroundCoverScatterInputs {
  readonly viewProjection: ArrayLike<number>;
  readonly cameraPosition: readonly [number, number, number];
  readonly surface: GroundCoverSurface;
  readonly layers: readonly GroundCoverLayer[];
  readonly maxInstances?: number;
  readonly windMaxDisplacement?: number;
}

export interface GroundCoverVisibilityInputs {
  readonly width: number;
  readonly height: number;
  readonly viewMatrix: ArrayLike<number>;
  readonly projectionMatrix: ArrayLike<number>;
  readonly viewProjection: ArrayLike<number>;
  readonly inverseViewProjection: ArrayLike<number>;
  readonly previousView: ArrayLike<number>;
  readonly previousProjection: ArrayLike<number>;
  readonly cameraPosition: readonly [number, number, number];
  readonly hasPreviousCamera: boolean;
  readonly surface: GroundCoverSurface;
  readonly preExposure: GPUBuffer;
  readonly wind?: GlobalWindBindings;
  readonly sourceDepth: GPUTexture;
  readonly depthTarget: GPUTexture;
  readonly visibilityTarget: GPUTexture;
}

export interface GroundCoverShadeInputs {
  readonly width: number;
  readonly height: number;
  readonly visibilityTarget: GPUTexture;
  readonly depthTarget: GPUTexture;
  readonly colorTarget: GPUTexture;
  readonly lightingEntries: readonly GPUBindGroupEntry[];
  readonly hasLights: boolean;
  readonly physicalSun: boolean;
  readonly vsmFilter: VsmFilterMode | null;
  readonly wind?: GlobalWindBindings;
  readonly sunShadowMaskTexture?: GPUTexture;
  readonly surfaceWeather?: boolean;
  readonly temporal?: {
    readonly seedTarget: GPUTexture;
    readonly responseTarget: GPUTexture;
    readonly identityTarget: GPUTexture;
  };
}

interface ShadeVariant {
  pipeline?: GPUComputePipeline;
  ready?: Promise<void>;
  readonly group0Layout: GPUBindGroupLayout;
  readonly group1Layout: GPUBindGroupLayout;
  readonly group2Layout: GPUBindGroupLayout;
  readonly group3Layout?: GPUBindGroupLayout;
  readonly requiredLightingBindings: Set<number>;
}

interface MeshShadeVariant {
  pipeline?: GPURenderPipeline;
  ready?: Promise<void>;
  readonly group0Layout: GPUBindGroupLayout;
  readonly group1Layout: GPUBindGroupLayout;
  readonly group2Layout: GPUBindGroupLayout;
  readonly group3Layout?: GPUBindGroupLayout;
  readonly requiredLightingBindings: Set<number>;
}

interface MeshProtoGpu {
  readonly vertexBuffer: GPUBuffer;
  readonly indexBuffer: GPUBuffer;
  readonly indexFormat: GPUIndexFormat;
  readonly indexCount: number;
  readonly albedoTexture: GPUTexture;
  readonly albedoView: GPUTextureView;
  readonly normalTexture?: GPUTexture;
  readonly normalView: GPUTextureView;
  readonly matUbo: GPUBuffer;
  readonly heightMeters: number;
  readonly boundingRadius: number;
  readonly baseScale: number;
  readonly alphaCutoff: number;
}

interface SurfaceGpuCache {
  revision: number;
  heightTexture?: GPUTexture;
  heightView?: GPUTextureView;
  densityTexture?: GPUTexture;
  densityView?: GPUTextureView;
  albedoTexture?: GPUTexture;
  albedoView?: GPUTextureView;
  handles: ResourceHandle[];
}

/**
 * Lazy GPU owner for Channel B Procedural Ground Cover:
 * - Scope 332: Camera-centered sliding-window scatter into bounded 24 B/instance GPU buffer
 * - Scope 333: Hardware Early-Z curved Bezier blade Visibility Raster (r32uint + depth32float)
 * - Scope 335: 1x zero-overdraw Deferred Compute Shade (Filament PBR/SSS + VSM x Bend SSS + Wind TAA)
 *
 * Strictly zero GPU allocations and zero passes when a scene has no ground-cover layers (V5).
 */
export class GroundCoverPass {
  private readonly handles: ResourceHandle[] = [];
  private destroyed = false;

  // Bounded 24 B/instance pool (never enters GpuScene, V1)
  private instanceCapacity = 0;
  private highCapacity = 0;
  private lowStart = 0;
  private lowCapacity = 0;
  private instanceBuffer?: GPUBuffer;
  private instanceHandle?: ResourceHandle;
  private indirectBuffer?: GPUBuffer;
  private indirectTemplateBuffer?: GPUBuffer;
  private layersBuffer?: GPUBuffer;
  private scatterUbo?: GPUBuffer;
  private viewUbo?: GPUBuffer;
  private flatGroundUbo?: GPUBuffer;
  private highIndexBuffer?: GPUBuffer;
  private lowIndexBuffer?: GPUBuffer;
  private linearSampler?: GPUSampler;
  private fallbackHeightTex?: GPUTexture;
  private fallbackDensityTex?: GPUTexture;
  private fallbackAlbedoTex?: GPUTexture;

  // Pipelines
  private scatterG0Layout?: GPUBindGroupLayout;
  private scatterG1Layout?: GPUBindGroupLayout;
  private scatterPipelinesQueued = false;
  private scatterPipelinesReady: Promise<void> | undefined;
  private scatterPipeline?: GPUComputePipeline;
  private clampPipeline?: GPUComputePipeline;
  private meshScatterPipeline?: GPUComputePipeline;
  private meshClampPipeline?: GPUComputePipeline;

  // Lazy Channel B Authored 3D Mesh resources (0 B when unused, V5)
  private meshInstanceBuffer?: GPUBuffer;
  private meshIndirectBuffer?: GPUBuffer;
  private meshIndirectTemplateBuffer?: GPUBuffer;
  private anisoSampler?: GPUSampler;
  private fallbackNormalTex?: GPUTexture;
  private fallbackNormalView?: GPUTextureView;
  private readonly meshProtoCache = new WeakMap<GroundCoverMeshPrototype, MeshProtoGpu>();
  private readonly ownedMeshObjects: Array<{ destroy(): void }> = [];
  private readonly meshPrepassPipelines = new Map<
    string,
    {
      pipeline?: GPURenderPipeline;
      ready?: Promise<void>;
      readonly g0: GPUBindGroupLayout;
      readonly g1: GPUBindGroupLayout;
      readonly g2?: GPUBindGroupLayout;
    }
  >();
  private readonly meshShadeVariants = new Map<string, MeshShadeVariant>();
  private lastActiveBladeCount = 0;
  private lastActiveMeshEntries: Array<{
    readonly meshSlot: number;
    readonly layerIndex: number;
    readonly gpu: MeshProtoGpu;
  }> = [];

  private readonly visPipelines = new Map<
    string,
    {
      high?: GPURenderPipeline;
      low?: GPURenderPipeline;
      ready?: Promise<void>;
      readonly g0: GPUBindGroupLayout;
      readonly g1?: GPUBindGroupLayout;
    }
  >();
  private readonly shadeVariants = new Map<string, ShadeVariant>();

  // Surface texture cache
  private surfaceCache: SurfaceGpuCache = { revision: -1, handles: [] };

  // Scratch CPU buffers
  private readonly layerData = new ArrayBuffer(MAX_GROUND_COVER_LAYERS * GROUND_COVER_LAYER_STRIDE_BYTES);
  private readonly layerF32 = new Float32Array(this.layerData);
  private readonly layerU32 = new Uint32Array(this.layerData);
  private readonly scatterData = new ArrayBuffer(MAX_GROUND_COVER_LAYERS * GROUND_COVER_SCATTER_UNIFORM_STRIDE);
  private readonly scatterF32 = new Float32Array(this.scatterData);
  private readonly scatterI32 = new Int32Array(this.scatterData);
  private readonly scatterU32 = new Uint32Array(this.scatterData);
  private readonly viewCpu = new Float32Array(GROUND_COVER_VIEW_UNIFORM_BYTES / 4);
  private readonly flatGroundCpu = new Float32Array(4);

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  async preparePipelines(options: {
    readonly vsmFilter: VsmFilterMode | null;
    readonly temporal: boolean;
    readonly physicalSun: boolean;
    readonly hasLights: boolean;
    readonly windEnabled: boolean;
    readonly sunShadowMask: boolean;
    readonly surfaceWeather: boolean;
    readonly hasMeshLayers?: boolean;
  }): Promise<void> {
    if (this.destroyed) return;
    this.ensureCoreResources(1024);
    const vis = this.getOrCreateVisPipelines(options.windEnabled);
    const shade = this.getOrCreateShadeVariant(
      options.vsmFilter,
      options.temporal,
      options.physicalSun,
      options.hasLights,
      options.windEnabled,
      options.sunShadowMask,
      options.surfaceWeather
    );
    const jobs: Promise<void>[] = [];
    if (this.scatterPipelinesReady) jobs.push(this.scatterPipelinesReady);
    if (vis.ready) jobs.push(vis.ready);
    if (shade.ready) jobs.push(shade.ready);
    if (options.hasMeshLayers) {
      const meshPre = this.getOrCreateMeshPrepassPipeline(options.windEnabled);
      const meshShade = this.getOrCreateMeshShadeVariant(
        options.vsmFilter,
        options.physicalSun,
        options.hasLights,
        options.windEnabled,
        options.sunShadowMask,
        options.surfaceWeather
      );
      if (meshPre.ready) jobs.push(meshPre.ready);
      if (meshShade.ready) jobs.push(meshShade.ready);
    }
    await Promise.all(jobs);
  }

  /** Exposes indirect buffer for diagnostic/oracle readback (read-only). */
  get indirectArgsBuffer(): GPUBuffer | undefined {
    return this.indirectBuffer;
  }

  /** Exposes mesh-mode indirect buffer for diagnostic/oracle readback (read-only). */
  get meshIndirectArgsBuffer(): GPUBuffer | undefined {
    return this.meshIndirectBuffer;
  }

  /** Exposes bounded 24 B/instance buffer for diagnostic/oracle verification (read-only). */
  get boundedInstanceBuffer(): GPUBuffer | undefined {
    return this.instanceBuffer;
  }

  get allocatedCapacity(): number {
    return this.instanceCapacity;
  }

  private track(
    label: string,
    kind: "buffer" | "texture",
    bytes: number,
    _usage: number,
    target?: ResourceHandle[],
    resource?: object
  ): ResourceHandle | undefined {
    if (!this.accounting) return undefined;
    const h = this.accounting.created(
      {
        owner: "GroundCoverPass",
        label,
        kind,
        category: "resident",
        bytes
      },
      resource
    );
    (target ?? this.handles).push(h);
    return h;
  }

  private ensureCoreResources(requestedMax: number): void {
    const desired = Math.min(
      MAX_GROUND_COVER_INSTANCES,
      Math.max(1024, Math.floor(requestedMax || DEFAULT_GROUND_COVER_MAX_INSTANCES))
    );

    if (!this.scatterPipelinesQueued) {
      this.scatterPipelinesQueued = true;
      this.scatterG0Layout = this.device.createBindGroupLayout({
        label: "GroundCover/scatterG0",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 160 } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
        ]
      });
      this.scatterG1Layout = this.device.createBindGroupLayout({
        label: "GroundCover/scatterG1",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
        ]
      });
      const mod = this.device.createShaderModule({
        label: "GroundCover/scatterModule",
        code: GROUND_COVER_SCATTER_WGSL
      });
      const layout = this.device.createPipelineLayout({
        bindGroupLayouts: [this.scatterG0Layout, this.scatterG1Layout]
      });
      const queue = PipelineCompilationQueue.forDevice(this.device);
      const compileJobs: Promise<void>[] = [];
      const compile = (label: string, entryPoint: string, assign: (p: GPUComputePipeline) => void) => {
        const job = queue
          .run(
            () =>
              this.device.createComputePipelineAsync({
                label,
                layout,
                compute: { module: mod, entryPoint }
              }),
            label,
            PipelineCompilationPriority.Material
          )
          .then((p) => {
            if (!this.destroyed) assign(p);
          });
        compileJobs.push(job);
      };
      compile("GroundCover/scatterPipeline", "cs_ground_cover_scatter", (p) => {
        this.scatterPipeline = p;
      });
      compile("GroundCover/clampIndirectPipeline", "cs_ground_cover_clamp_indirect", (p) => {
        this.clampPipeline = p;
      });
      compile("GroundCover/meshScatterPipeline", "cs_ground_cover_mesh_scatter", (p) => {
        this.meshScatterPipeline = p;
      });
      compile("GroundCover/meshClampPipeline", "cs_ground_cover_mesh_clamp", (p) => {
        this.meshClampPipeline = p;
      });
      this.scatterPipelinesReady = Promise.all(compileJobs).then(() => undefined);
      void this.scatterPipelinesReady.catch(() => undefined);

      this.indirectBuffer = this.device.createBuffer({
        label: "GroundCover/indirectArgs",
        size: GROUND_COVER_INDIRECT_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
      this.track("GroundCover/indirectArgs", "buffer", GROUND_COVER_INDIRECT_BYTES, this.indirectBuffer.usage);

      this.indirectTemplateBuffer = this.device.createBuffer({
        label: "GroundCover/indirectTemplate",
        size: GROUND_COVER_INDIRECT_BYTES,
        usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      this.track("GroundCover/indirectTemplate", "buffer", GROUND_COVER_INDIRECT_BYTES, this.indirectTemplateBuffer.usage);

      const layersBytes = MAX_GROUND_COVER_LAYERS * GROUND_COVER_LAYER_STRIDE_BYTES;
      this.layersBuffer = this.device.createBuffer({
        label: "GroundCover/layers",
        size: layersBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.track("GroundCover/layers", "buffer", layersBytes, this.layersBuffer.usage);

      const scatterUboBytes = MAX_GROUND_COVER_LAYERS * GROUND_COVER_SCATTER_UNIFORM_STRIDE;
      this.scatterUbo = this.device.createBuffer({
        label: "GroundCover/scatterUbo",
        size: scatterUboBytes,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.track("GroundCover/scatterUbo", "buffer", scatterUboBytes, this.scatterUbo.usage);

      this.viewUbo = this.device.createBuffer({
        label: "GroundCover/viewUbo",
        size: GROUND_COVER_VIEW_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.track("GroundCover/viewUbo", "buffer", GROUND_COVER_VIEW_UNIFORM_BYTES, this.viewUbo.usage);

      this.flatGroundUbo = this.device.createBuffer({
        label: "GroundCover/flatGroundUbo",
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.track("GroundCover/flatGroundUbo", "buffer", 16, this.flatGroundUbo.usage);

      const hiIdxRaw = buildBladeIndicesCpu(GROUND_COVER_HIGH_SEGMENTS);
      const hiIdx = new Uint16Array((hiIdxRaw.length + 1) & ~1);
      hiIdx.set(hiIdxRaw);
      this.highIndexBuffer = this.device.createBuffer({
        label: "GroundCover/highBladeIndices",
        size: hiIdx.byteLength,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST
      });
      this.device.queue.writeBuffer(this.highIndexBuffer, 0, hiIdx.buffer, hiIdx.byteOffset, hiIdx.byteLength);
      this.track("GroundCover/highBladeIndices", "buffer", hiIdx.byteLength, this.highIndexBuffer.usage);

      const loIdxRaw = buildBladeIndicesCpu(GROUND_COVER_LOW_SEGMENTS);
      const loIdx = new Uint16Array((loIdxRaw.length + 1) & ~1);
      loIdx.set(loIdxRaw);
      this.lowIndexBuffer = this.device.createBuffer({
        label: "GroundCover/lowBladeIndices",
        size: loIdx.byteLength,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST
      });
      this.device.queue.writeBuffer(this.lowIndexBuffer, 0, loIdx.buffer, loIdx.byteOffset, loIdx.byteLength);
      this.track("GroundCover/lowBladeIndices", "buffer", loIdx.byteLength, this.lowIndexBuffer.usage);

      this.linearSampler = this.device.createSampler({
        label: "GroundCover/linearClamp",
        magFilter: "linear",
        minFilter: "linear",
        addressModeU: "clamp-to-edge",
        addressModeV: "clamp-to-edge"
      });

      this.fallbackHeightTex = this.device.createTexture({
        label: "GroundCover/fallbackHeight1x1",
        size: [1, 1, 1],
        format: "r32float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      this.device.queue.writeTexture(
        { texture: this.fallbackHeightTex },
        new Float32Array([0]),
        { bytesPerRow: 4 },
        [1, 1, 1]
      );
      this.track("GroundCover/fallbackHeight1x1", "texture", 4, this.fallbackHeightTex.usage);

      this.fallbackDensityTex = this.device.createTexture({
        label: "GroundCover/fallbackDensity1x1",
        size: [1, 1, 1],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      this.device.queue.writeTexture(
        { texture: this.fallbackDensityTex },
        new Uint8Array([255, 255, 255, 255]),
        { bytesPerRow: 4 },
        [1, 1, 1]
      );
      this.track("GroundCover/fallbackDensity1x1", "texture", 4, this.fallbackDensityTex.usage);

      this.fallbackAlbedoTex = this.device.createTexture({
        label: "GroundCover/fallbackAlbedo1x1",
        size: [1, 1, 1],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      this.device.queue.writeTexture(
        { texture: this.fallbackAlbedoTex },
        new Uint8Array([90, 110, 60, 255]),
        { bytesPerRow: 4 },
        [1, 1, 1]
      );
      this.track("GroundCover/fallbackAlbedo1x1", "texture", 4, this.fallbackAlbedoTex.usage);
    }

    if (desired !== this.instanceCapacity || !this.instanceBuffer) {
      if (this.instanceBuffer) {
        this.instanceBuffer.destroy();
        if (this.instanceHandle !== undefined) {
          this.accounting?.destroyed(this.instanceHandle);
          this.instanceHandle = undefined;
        }
      }
      const buckets = computeGroundCoverLodBucketsCpu(desired);
      this.instanceCapacity = desired;
      this.highCapacity = buckets.highCapacity;
      this.lowStart = buckets.lowStart;
      this.lowCapacity = buckets.lowCapacity;

      const bytes = desired * GROUND_COVER_INSTANCE_BYTES;
      this.instanceBuffer = this.device.createBuffer({
        label: "GroundCover/boundedInstances24B",
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      this.instanceHandle = this.accounting?.created(
        {
          owner: "GroundCoverPass",
          label: "GroundCover/boundedInstances24B",
          kind: "buffer",
          category: "resident",
          bytes
        },
        this.instanceBuffer
      );

      const template = new Uint32Array([
        GROUND_COVER_HIGH_INDEX_COUNT, 0, 0, 0, 0,
        GROUND_COVER_LOW_INDEX_COUNT, 0, 0, 0, this.lowStart
      ]);
      this.device.queue.writeBuffer(this.indirectTemplateBuffer!, 0, template);
    }
  }

  private ensureSurfaceTextures(surface: GroundCoverSurface): void {
    if (this.surfaceCache.revision === surface.revision) {
      return;
    }
    this.releaseSurfaceCache();
    this.surfaceCache.revision = surface.revision;

    if (surface.heightMap) {
      const { width, height, data } = surface.heightMap;
      const tex = this.device.createTexture({
        label: "GroundCover/surfaceHeight",
        size: [width, height, 1],
        format: "r32float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      this.device.queue.writeTexture(
        { texture: tex },
        data.buffer as ArrayBuffer,
        { offset: data.byteOffset, bytesPerRow: width * 4, rowsPerImage: height },
        [width, height, 1]
      );
      this.surfaceCache.heightTexture = tex;
      this.surfaceCache.heightView = tex.createView();
      this.track("GroundCover/surfaceHeight", "texture", width * height * 4, tex.usage, this.surfaceCache.handles);
    }

    if (surface.densityMap) {
      const { width, height, data } = surface.densityMap;
      const tex = this.device.createTexture({
        label: "GroundCover/surfaceDensity",
        size: [width, height, 1],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      this.device.queue.writeTexture(
        { texture: tex },
        data.buffer as ArrayBuffer,
        { offset: data.byteOffset, bytesPerRow: width * 4, rowsPerImage: height },
        [width, height, 1]
      );
      this.surfaceCache.densityTexture = tex;
      this.surfaceCache.densityView = tex.createView();
      this.track("GroundCover/surfaceDensity", "texture", width * height * 4, tex.usage, this.surfaceCache.handles);
    }

    if (surface.albedoMap) {
      const { width, height, data } = surface.albedoMap;
      const tex = this.device.createTexture({
        label: "GroundCover/surfaceAlbedo",
        size: [width, height, 1],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      this.device.queue.writeTexture(
        { texture: tex },
        data.buffer as ArrayBuffer,
        { offset: data.byteOffset, bytesPerRow: width * 4, rowsPerImage: height },
        [width, height, 1]
      );
      this.surfaceCache.albedoTexture = tex;
      this.surfaceCache.albedoView = tex.createView();
      this.track("GroundCover/surfaceAlbedo", "texture", width * height * 4, tex.usage, this.surfaceCache.handles);
    }
  }

  private releaseSurfaceCache(): void {
    this.surfaceCache.heightTexture?.destroy();
    this.surfaceCache.densityTexture?.destroy();
    this.surfaceCache.albedoTexture?.destroy();
    for (const h of this.surfaceCache.handles) {
      this.accounting?.destroyed(h);
    }
    this.surfaceCache = { revision: -1, handles: [] };
  }

  private getOrCreateVisPipelines(windEnabled: boolean) {
    const key = windEnabled ? "wind" : "static";
    const cached = this.visPipelines.get(key);
    if (cached) return cached;

    const g0 = this.device.createBindGroupLayout({
      label: `GroundCover/visG0-${key}`,
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } }
      ]
    });
    const g1 = windEnabled
      ? this.device.createBindGroupLayout({
          label: "GroundCover/visG1-wind",
          entries: foliageWindConsumerLayoutEntries(0, 1, 2, GPUShaderStage.VERTEX)
        })
      : undefined;
    const layout = this.device.createPipelineLayout({
      bindGroupLayouts: g1 ? [g0, g1] : [g0]
    });

    const entry: {
      high?: GPURenderPipeline;
      low?: GPURenderPipeline;
      ready?: Promise<void>;
      readonly g0: GPUBindGroupLayout;
      readonly g1?: GPUBindGroupLayout;
    } = { g0, g1 };
    this.visPipelines.set(key, entry);

    const queue = PipelineCompilationQueue.forDevice(this.device);
    const buildAsync = (segments: number, tag: string, assign: (p: GPURenderPipeline) => void): Promise<void> => {
      const mod = this.device.createShaderModule({
        label: `GroundCover/vis-${tag}-${key}`,
        code: groundCoverVisibilityWgsl(segments, windEnabled)
      });
      return queue
        .run(
          () =>
            this.device.createRenderPipelineAsync({
              label: `GroundCover/visPipe-${tag}-${key}`,
              layout,
              vertex: { module: mod, entryPoint: "vs_ground_cover_vis" },
              fragment: {
                module: mod,
                entryPoint: "fs_ground_cover_vis",
                targets: [{ format: "r32uint" }]
              },
              primitive: { topology: "triangle-list", cullMode: "none" },
              depthStencil: {
                format: "depth32float",
                depthWriteEnabled: true,
                depthCompare: "greater-equal"
              }
            }),
          `GroundCover/visPipe-${tag}-${key}`,
          PipelineCompilationPriority.Material
        )
        .then((p) => {
          if (!this.destroyed && this.visPipelines.get(key) === entry) assign(p);
        });
    };
    entry.ready = Promise.all([
      buildAsync(GROUND_COVER_HIGH_SEGMENTS, "high", (p) => {
        entry.high = p;
      }),
      buildAsync(GROUND_COVER_LOW_SEGMENTS, "low", (p) => {
        entry.low = p;
      })
    ]).then(() => undefined);
    void entry.ready.catch(() => undefined);
    return entry;
  }

  private getOrCreateShadeVariant(
    vsmFilter: VsmFilterMode | null,
    temporal: boolean,
    physicalSun: boolean,
    hasLights: boolean,
    windEnabled: boolean,
    sunShadowMask: boolean,
    surfaceWeather: boolean
  ): ShadeVariant {
    const key = `${vsmFilter ?? "none"}/${temporal}/${physicalSun}/${hasLights}/${windEnabled}/${sunShadowMask}/${surfaceWeather}`;
    const existing = this.shadeVariants.get(key);
    if (existing) return existing;

    const g0Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } }
    ];
    if (sunShadowMask) {
      g0Entries.push({
        binding: 8,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "unfilterable-float" }
      });
    }
    const group0Layout = this.device.createBindGroupLayout({
      label: `GroundCover/shadeG0-${key}`,
      entries: g0Entries
    });

    const g1Entries: GPUBindGroupLayoutEntry[] = [];
    const requiredLightingBindings = new Set<number>([5, 6, 7, 15]);
    if (hasLights) {
      requiredLightingBindings.add(0);
      g1Entries.push({ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } });
    }
    g1Entries.push(
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
      { binding: 15, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
    );
    if (vsmFilter !== null) {
      requiredLightingBindings.add(2);
      requiredLightingBindings.add(8);
      requiredLightingBindings.add(9);
      requiredLightingBindings.add(10);
      requiredLightingBindings.add(16);
      g1Entries.push(
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 10, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 16, visibility: GPUShaderStage.COMPUTE, sampler: { type: "non-filtering" } }
      );
    }
    if (physicalSun) {
      requiredLightingBindings.add(12);
      requiredLightingBindings.add(14);
      requiredLightingBindings.add(20);
      g1Entries.push(
        { binding: 12, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: PHYSICAL_ATMOSPHERE_UNIFORM_BYTES } },
        { binding: 14, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 20, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
      );
    }
    if (surfaceWeather) {
      requiredLightingBindings.add(FOLIAGE_WEATHER_UNIFORM_BINDING);
      g1Entries.push(foliageWeatherLayoutEntry(GPUShaderStage.COMPUTE));
    }
    const group1Layout = this.device.createBindGroupLayout({
      label: `GroundCover/shadeG1-${key}`,
      entries: g1Entries
    });

    const g2Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
    ];
    if (temporal) {
      g2Entries.push(
        { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rg32uint", access: "write-only" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba8unorm", access: "write-only" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "r32uint", access: "write-only" } }
      );
    }
    const group2Layout = this.device.createBindGroupLayout({
      label: `GroundCover/shadeG2-${key}`,
      entries: g2Entries
    });

    const group3Layout = windEnabled
      ? this.device.createBindGroupLayout({
          label: `GroundCover/shadeG3-wind`,
          entries: foliageWindConsumerLayoutEntries(0, 1, 2, GPUShaderStage.COMPUTE)
        })
      : undefined;

    const code = groundCoverShadeWgsl({
      vsmFilter,
      temporal,
      physicalSun,
      hasLights,
      windEnabled,
      sunShadowMask,
      surfaceWeather
    });
    const mod = this.device.createShaderModule({
      label: `GroundCover/shade-${key}`,
      code
    });
    const variant: ShadeVariant = {
      group0Layout,
      group1Layout,
      group2Layout,
      group3Layout,
      requiredLightingBindings
    };
    this.shadeVariants.set(key, variant);
    const pipeLayout = this.device.createPipelineLayout({
      bindGroupLayouts: group3Layout
        ? [group0Layout, group1Layout, group2Layout, group3Layout]
        : [group0Layout, group1Layout, group2Layout]
    });
    variant.ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        () =>
          this.device.createComputePipelineAsync({
            label: `GroundCover/shadePipe-${key}`,
            layout: pipeLayout,
            compute: { module: mod, entryPoint: "cs_ground_cover_shade" }
          }),
        `GroundCover/shadePipe-${key}`,
        PipelineCompilationPriority.Material
      )
      .then((pipeline) => {
        if (!this.destroyed && this.shadeVariants.get(key) === variant) {
          variant.pipeline = pipeline;
        }
      });
    void variant.ready.catch(() => undefined);
    return variant;
  }

  private ensureMeshCoreResources(): void {
    if (this.meshInstanceBuffer) return;

    const totalSlots = MAX_MESH_GROUND_COVER_LAYERS * GROUND_COVER_MESH_SLOT_CAPACITY;
    const bytes = totalSlots * GROUND_COVER_INSTANCE_BYTES;
    this.meshInstanceBuffer = this.device.createBuffer({
      label: "GroundCover/meshInstances24B",
      size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    this.track("GroundCover/meshInstances24B", "buffer", bytes, this.meshInstanceBuffer.usage);

    this.meshIndirectBuffer = this.device.createBuffer({
      label: "GroundCover/meshIndirectArgs",
      size: GROUND_COVER_MESH_INDIRECT_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    });
    this.track("GroundCover/meshIndirectArgs", "buffer", GROUND_COVER_MESH_INDIRECT_BYTES, this.meshIndirectBuffer.usage);

    this.meshIndirectTemplateBuffer = this.device.createBuffer({
      label: "GroundCover/meshIndirectTemplate",
      size: GROUND_COVER_MESH_INDIRECT_BYTES,
      usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    this.track("GroundCover/meshIndirectTemplate", "buffer", GROUND_COVER_MESH_INDIRECT_BYTES, this.meshIndirectTemplateBuffer.usage);

    this.anisoSampler = this.device.createSampler({
      label: "GroundCover/meshAnisoRepeat",
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "linear",
      maxAnisotropy: 8,
      addressModeU: "repeat",
      addressModeV: "repeat"
    });

    this.fallbackNormalTex = this.device.createTexture({
      label: "GroundCover/fallbackNormal1x1",
      size: [1, 1, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    this.device.queue.writeTexture(
      { texture: this.fallbackNormalTex },
      new Uint8Array([128, 128, 255, 255]),
      { bytesPerRow: 4 },
      [1, 1, 1]
    );
    this.fallbackNormalView = this.fallbackNormalTex.createView();
    this.track("GroundCover/fallbackNormal1x1", "texture", 4, this.fallbackNormalTex.usage);
  }

  private getOrCreateMeshProto(proto: GroundCoverMeshPrototype): MeshProtoGpu {
    const cached = this.meshProtoCache.get(proto);
    if (cached) return cached;

    this.ensureMeshCoreResources();
    const vCount = proto.positions.length / 3;
    const interleaved = new Float32Array(vCount * 8);
    let maxY = 0.05;
    let maxR2 = 0.04;
    for (let i = 0; i < vCount; i++) {
      const px = proto.positions[i * 3]!;
      const py = proto.positions[i * 3 + 1]!;
      const pz = proto.positions[i * 3 + 2]!;
      if (py > maxY) maxY = py;
      const r2 = px * px + py * py + pz * pz;
      if (r2 > maxR2) maxR2 = r2;
      interleaved[i * 8 + 0] = px;
      interleaved[i * 8 + 1] = py;
      interleaved[i * 8 + 2] = pz;
      interleaved[i * 8 + 3] = proto.normals[i * 3] ?? 0;
      interleaved[i * 8 + 4] = proto.normals[i * 3 + 1] ?? 1;
      interleaved[i * 8 + 5] = proto.normals[i * 3 + 2] ?? 0;
      interleaved[i * 8 + 6] = proto.uvs[i * 2] ?? 0;
      interleaved[i * 8 + 7] = proto.uvs[i * 2 + 1] ?? 0;
    }

    const vertexBuffer = this.device.createBuffer({
      label: `GroundCover/meshVerts/${proto.name ?? "proto"}`,
      size: Math.max(32, interleaved.byteLength),
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST
    });
    this.device.queue.writeBuffer(vertexBuffer, 0, interleaved.buffer, interleaved.byteOffset, interleaved.byteLength);
    this.ownedMeshObjects.push(vertexBuffer);
    this.track(vertexBuffer.label, "buffer", vertexBuffer.size, vertexBuffer.usage);

    const isU16 = proto.indices instanceof Uint16Array;
    const indexFormat: GPUIndexFormat = isU16 ? "uint16" : "uint32";
    const indexCount = proto.indices.length;
    const paddedIdxBytes = Math.max(4, (proto.indices.byteLength + 3) & ~3);
    const indexBuffer = this.device.createBuffer({
      label: `GroundCover/meshIdx/${proto.name ?? "proto"}`,
      size: paddedIdxBytes,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST
    });
    if (paddedIdxBytes === proto.indices.byteLength) {
      this.device.queue.writeBuffer(
        indexBuffer,
        0,
        proto.indices.buffer as ArrayBuffer,
        proto.indices.byteOffset,
        proto.indices.byteLength
      );
    } else {
      const padded = new Uint8Array(paddedIdxBytes);
      padded.set(new Uint8Array(proto.indices.buffer as ArrayBuffer, proto.indices.byteOffset, proto.indices.byteLength));
      this.device.queue.writeBuffer(indexBuffer, 0, padded);
    }
    this.ownedMeshObjects.push(indexBuffer);
    this.track(indexBuffer.label, "buffer", indexBuffer.size, indexBuffer.usage);

    const alphaCutoff = proto.alphaCutoff ?? 0.35;
    const albedoMips =
      proto.albedoMap.mips && proto.albedoMap.mips.length > 0
        ? proto.albedoMap.mips
        : buildCoveragePreservingMipChain(
            proto.albedoMap.data,
            proto.albedoMap.width,
            proto.albedoMap.height,
            alphaCutoff
          );
    const albedoTexture = this.device.createTexture({
      label: `GroundCover/meshAlbedo/${proto.name ?? "proto"}`,
      size: [proto.albedoMap.width, proto.albedoMap.height, 1],
      mipLevelCount: albedoMips.length,
      format: "rgba8unorm-srgb",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    let albedoBytes = 0;
    for (let mip = 0; mip < albedoMips.length; mip++) {
      const lvl = albedoMips[mip]!;
      this.device.queue.writeTexture(
        { texture: albedoTexture, mipLevel: mip },
        lvl.data.buffer as ArrayBuffer,
        { offset: lvl.data.byteOffset, bytesPerRow: lvl.width * 4, rowsPerImage: lvl.height },
        [lvl.width, lvl.height, 1]
      );
      albedoBytes += lvl.width * lvl.height * 4;
    }
    const albedoView = albedoTexture.createView();
    this.ownedMeshObjects.push(albedoTexture);
    this.track(albedoTexture.label, "texture", albedoBytes, albedoTexture.usage);

    let normalTexture: GPUTexture | undefined;
    let normalView = this.fallbackNormalView!;
    if (proto.normalMap) {
      const normMips =
        proto.normalMap.mips && proto.normalMap.mips.length > 0
          ? proto.normalMap.mips
          : buildCoveragePreservingMipChain(
              proto.normalMap.data,
              proto.normalMap.width,
              proto.normalMap.height,
              0
            );
      normalTexture = this.device.createTexture({
        label: `GroundCover/meshNormal/${proto.name ?? "proto"}`,
        size: [proto.normalMap.width, proto.normalMap.height, 1],
        mipLevelCount: normMips.length,
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      let normBytes = 0;
      for (let mip = 0; mip < normMips.length; mip++) {
        const lvl = normMips[mip]!;
        this.device.queue.writeTexture(
          { texture: normalTexture, mipLevel: mip },
          lvl.data.buffer as ArrayBuffer,
          { offset: lvl.data.byteOffset, bytesPerRow: lvl.width * 4, rowsPerImage: lvl.height },
          [lvl.width, lvl.height, 1]
        );
        normBytes += lvl.width * lvl.height * 4;
      }
      normalView = normalTexture.createView();
      this.ownedMeshObjects.push(normalTexture);
      this.track(normalTexture.label, "texture", normBytes, normalTexture.usage);
    }

    const heightMeters = proto.heightMeters ?? maxY;
    const boundingRadius = proto.boundingRadius ?? Math.sqrt(maxR2);
    const baseScale = proto.baseScale ?? 1.0;
    const matUbo = this.device.createBuffer({
      label: `GroundCover/meshMat/${proto.name ?? "proto"}`,
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.device.queue.writeBuffer(
      matUbo,
      0,
      new Float32Array([alphaCutoff, proto.normalMap ? 1.0 : 0.0, heightMeters, proto.slopeAlign ?? 0.45])
    );
    this.ownedMeshObjects.push(matUbo);
    this.track(matUbo.label, "buffer", 16, matUbo.usage);

    const gpu: MeshProtoGpu = {
      vertexBuffer,
      indexBuffer,
      indexFormat,
      indexCount,
      albedoTexture,
      albedoView,
      normalTexture,
      normalView,
      matUbo,
      heightMeters,
      boundingRadius,
      baseScale,
      alphaCutoff
    };
    this.meshProtoCache.set(proto, gpu);
    return gpu;
  }

  private getOrCreateMeshPrepassPipeline(windEnabled: boolean) {
    const key = windEnabled ? "wind" : "static";
    const cached = this.meshPrepassPipelines.get(key);
    if (cached) return cached;

    const g0 = this.device.createBindGroupLayout({
      label: `GroundCover/meshPreG0-${key}`,
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } }
      ]
    });
    const g1 = this.device.createBindGroupLayout({
      label: `GroundCover/meshPreG1-${key}`,
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } }
      ]
    });
    const g2 = windEnabled
      ? this.device.createBindGroupLayout({
          label: "GroundCover/meshPreG2-wind",
          entries: foliageWindConsumerLayoutEntries(0, 1, 2, GPUShaderStage.VERTEX)
        })
      : undefined;

    const mod = this.device.createShaderModule({
      label: `GroundCover/meshPrepass-${key}`,
      code: groundCoverMeshPrepassWgsl(windEnabled)
    });
    const entry: {
      pipeline?: GPURenderPipeline;
      ready?: Promise<void>;
      readonly g0: GPUBindGroupLayout;
      readonly g1: GPUBindGroupLayout;
      readonly g2?: GPUBindGroupLayout;
    } = { g0, g1, g2 };
    this.meshPrepassPipelines.set(key, entry);
    const pipeLayout = this.device.createPipelineLayout({ bindGroupLayouts: g2 ? [g0, g1, g2] : [g0, g1] });
    entry.ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        () =>
          this.device.createRenderPipelineAsync({
            label: `GroundCover/meshPrepassPipe-${key}`,
            layout: pipeLayout,
            vertex: {
              module: mod,
              entryPoint: "vs_ground_cover_mesh_prepass",
              buffers: [
                {
                  arrayStride: GROUND_COVER_MESH_VERTEX_STRIDE,
                  attributes: [
                    { shaderLocation: 0, offset: 0, format: "float32x3" },
                    { shaderLocation: 1, offset: 12, format: "float32x3" },
                    { shaderLocation: 2, offset: 24, format: "float32x2" }
                  ]
                }
              ]
            },
            fragment: {
              module: mod,
              entryPoint: "fs_ground_cover_mesh_prepass",
              targets: [{ format: "r32uint" }]
            },
            primitive: { topology: "triangle-list", cullMode: "none" },
            depthStencil: {
              format: "depth32float",
              depthWriteEnabled: true,
              depthCompare: "greater-equal"
            }
          }),
        `GroundCover/meshPrepassPipe-${key}`,
        PipelineCompilationPriority.Material
      )
      .then((pipeline) => {
        if (!this.destroyed && this.meshPrepassPipelines.get(key) === entry) {
          entry.pipeline = pipeline;
        }
      });
    void entry.ready.catch(() => undefined);
    return entry;
  }

  private getOrCreateMeshShadeVariant(
    vsmFilter: VsmFilterMode | null,
    physicalSun: boolean,
    hasLights: boolean,
    windEnabled: boolean,
    sunShadowMask: boolean,
    surfaceWeather: boolean
  ): MeshShadeVariant {
    const key = `${vsmFilter ?? "none"}/${physicalSun}/${hasLights}/${windEnabled}/${sunShadowMask}/${surfaceWeather}`;
    const existing = this.meshShadeVariants.get(key);
    if (existing) return existing;

    const g0Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } }
    ];
    if (sunShadowMask) {
      g0Entries.push({
        binding: 6,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: "unfilterable-float" }
      });
    }
    const group0Layout = this.device.createBindGroupLayout({
      label: `GroundCover/meshShadeG0-${key}`,
      entries: g0Entries
    });

    const g1Entries: GPUBindGroupLayoutEntry[] = [];
    const requiredLightingBindings = new Set<number>([5, 6, 7, 15]);
    if (hasLights) {
      requiredLightingBindings.add(0);
      g1Entries.push({ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } });
    }
    g1Entries.push(
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 15, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } }
    );
    if (vsmFilter !== null) {
      requiredLightingBindings.add(2);
      requiredLightingBindings.add(8);
      requiredLightingBindings.add(9);
      requiredLightingBindings.add(10);
      requiredLightingBindings.add(16);
      g1Entries.push(
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
        { binding: 8, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 9, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 10, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth" } },
        { binding: 16, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "non-filtering" } }
      );
    }
    if (physicalSun) {
      requiredLightingBindings.add(12);
      requiredLightingBindings.add(14);
      requiredLightingBindings.add(20);
      g1Entries.push(
        { binding: 12, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform", minBindingSize: PHYSICAL_ATMOSPHERE_UNIFORM_BYTES } },
        { binding: 14, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 20, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } }
      );
    }
    if (surfaceWeather) {
      requiredLightingBindings.add(FOLIAGE_WEATHER_UNIFORM_BINDING);
      g1Entries.push(foliageWeatherLayoutEntry(GPUShaderStage.FRAGMENT));
    }
    const group1Layout = this.device.createBindGroupLayout({
      label: `GroundCover/meshShadeG1-${key}`,
      entries: g1Entries
    });

    const group2Layout = this.device.createBindGroupLayout({
      label: `GroundCover/meshShadeG2-${key}`,
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } }
      ]
    });

    const group3Layout = windEnabled
      ? this.device.createBindGroupLayout({
          label: "GroundCover/meshShadeG3-wind",
          entries: foliageWindConsumerLayoutEntries(0, 1, 2, GPUShaderStage.VERTEX)
        })
      : undefined;

    const mod = this.device.createShaderModule({
      label: `GroundCover/meshShade-${key}`,
      code: groundCoverMeshShadeWgsl({
        vsmFilter,
        physicalSun,
        hasLights,
        windEnabled,
        sunShadowMask,
        surfaceWeather
      })
    });
    const variant: MeshShadeVariant = {
      group0Layout,
      group1Layout,
      group2Layout,
      group3Layout,
      requiredLightingBindings
    };
    this.meshShadeVariants.set(key, variant);
    const pipeLayout = this.device.createPipelineLayout({
      bindGroupLayouts: group3Layout
        ? [group0Layout, group1Layout, group2Layout, group3Layout]
        : [group0Layout, group1Layout, group2Layout]
    });
    variant.ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        () =>
          this.device.createRenderPipelineAsync({
            label: `GroundCover/meshShadePipe-${key}`,
            layout: pipeLayout,
            vertex: {
              module: mod,
              entryPoint: "vs_ground_cover_mesh_shade",
              buffers: [
                {
                  arrayStride: GROUND_COVER_MESH_VERTEX_STRIDE,
                  attributes: [
                    { shaderLocation: 0, offset: 0, format: "float32x3" },
                    { shaderLocation: 1, offset: 12, format: "float32x3" },
                    { shaderLocation: 2, offset: 24, format: "float32x2" }
                  ]
                }
              ]
            },
            fragment: {
              module: mod,
              entryPoint: "fs_ground_cover_mesh_shade",
              targets: [{ format: "rgba16float" }]
            },
            primitive: { topology: "triangle-list", cullMode: "none" },
            // Equal-depth test against Scope 333 prepass guarantees 1.0x shading with ZERO overdraw!
            depthStencil: {
              format: "depth32float",
              depthWriteEnabled: false,
              depthCompare: "equal"
            }
          }),
        `GroundCover/meshShadePipe-${key}`,
        PipelineCompilationPriority.Material
      )
      .then((pipeline) => {
        if (!this.destroyed && this.meshShadeVariants.get(key) === variant) {
          variant.pipeline = pipeline;
        }
      });
    void variant.ready.catch(() => undefined);
    return variant;
  }

  /**
   * Scope 332: Scatters all active GroundCoverLayers around the camera into the
   * bounded 24 B/instance GPU buffer and populates dual-LOD `drawIndexedIndirect` args.
   */
  encodeScatter(encoder: GPUCommandEncoder, inputs: GroundCoverScatterInputs): number {
    if (this.destroyed) {
      throw new Error("GroundCoverPass is destroyed");
    }
    const activeLayers = inputs.layers.filter((l) => l.enabled).slice(0, MAX_GROUND_COVER_LAYERS);
    this.lastActiveBladeCount = 0;
    this.lastActiveMeshEntries = [];
    if (activeLayers.length === 0) {
      return 0;
    }
    this.ensureCoreResources(inputs.maxInstances ?? DEFAULT_GROUND_COVER_MAX_INSTANCES);
    this.ensureSurfaceTextures(inputs.surface);

    const bladeLayerIndices: number[] = [];
    const meshEntries: Array<{ readonly meshSlot: number; readonly layerIndex: number; readonly gpu: MeshProtoGpu }> = [];
    const meshSlotByLayer = new Map<number, number>();
    const meshGpuByLayer = new Map<number, MeshProtoGpu>();

    for (let i = 0; i < activeLayers.length; i++) {
      const l = activeLayers[i]!;
      if (l.mesh) {
        if (meshEntries.length < MAX_MESH_GROUND_COVER_LAYERS) {
          const gpu = this.getOrCreateMeshProto(l.mesh);
          const meshSlot = meshEntries.length;
          meshEntries.push({ meshSlot, layerIndex: i, gpu });
          meshSlotByLayer.set(i, meshSlot);
          meshGpuByLayer.set(i, gpu);
        }
      } else {
        bladeLayerIndices.push(i);
      }
    }
    this.lastActiveBladeCount = bladeLayerIndices.length;
    this.lastActiveMeshEntries = meshEntries;

    // Pack active layer uniforms (160 B / layer)
    const lf = this.layerF32;
    const lu = this.layerU32;
    for (let i = 0; i < activeLayers.length; i++) {
      const l = activeLayers[i]!;
      const gpu = meshGpuByLayer.get(i);
      const b = (i * GROUND_COVER_LAYER_STRIDE_BYTES) >> 2;
      lf[b + 0] = l.baseColor[0];
      lf[b + 1] = l.baseColor[1];
      lf[b + 2] = l.baseColor[2];
      lf[b + 3] = l.roughness;

      lf[b + 4] = l.tipColor[0];
      lf[b + 5] = l.tipColor[1];
      lf[b + 6] = l.tipColor[2];
      lf[b + 7] = l.rootAo;

      lf[b + 8] = l.clumpColor[0];
      lf[b + 9] = l.clumpColor[1];
      lf[b + 10] = l.clumpColor[2];
      lf[b + 11] = l.curveFactor;

      lf[b + 12] = l.subsurfaceColor[0];
      lf[b + 13] = l.subsurfaceColor[1];
      lf[b + 14] = l.subsurfaceColor[2];
      lf[b + 15] = l.subsurfaceWeight;

      lf[b + 16] = l.subsurfacePower;
      lf[b + 17] = l.subsurfaceThickness;
      lf[b + 18] = l.rootNormalBlend;
      lf[b + 19] = l.rootColorBlend;

      lf[b + 20] = l.windStrength;
      lf[b + 21] = l.windFlutter;
      lf[b + 22] = gpu ? gpu.boundingRadius : l.bladeWidth;
      lf[b + 23] = gpu ? gpu.baseScale : l.bladeHeight;

      lf[b + 24] = l.cellSize;
      lf[b + 25] = l.maxDistance;
      lf[b + 26] = l.fadeStartDistance;
      lf[b + 27] = l.lodDistance;

      lf[b + 28] = l.heightRandomness;
      lf[b + 29] = gpu ? l.slopeAlign : l.leanMin;
      lf[b + 30] = gpu ? gpu.heightMeters : l.leanMax;
      lf[b + 31] = gpu ? gpu.alphaCutoff : l.distanceWidening;

      lf[b + 32] = l.clumpScale;
      lf[b + 33] = l.clumpStrength;
      lf[b + 34] = l.minSlopeCos;
      lf[b + 35] = l.minDensity;

      lu[b + 36] = l.bladesPerCell;
      lu[b + 37] = l.densityChannel;
      lu[b + 38] = l.seed >>> 0;
      lu[b + 39] = i >>> 0;
    }
    this.device.queue.writeBuffer(
      this.layersBuffer!,
      0,
      this.layerData,
      0,
      activeLayers.length * GROUND_COVER_LAYER_STRIDE_BYTES
    );

    // Pack per-layer scatter uniforms (256 B dynamic stride)
    const surf = inputs.surface;
    const sf = this.scatterF32;
    const si = this.scatterI32;
    const su = this.scatterU32;
    const windPadBits = new Uint32Array(new Float32Array([inputs.windMaxDisplacement ?? 0.5]).buffer)[0]!;
    const gridDims: number[] = [];

    for (let i = 0; i < activeLayers.length; i++) {
      const l = activeLayers[i]!;
      const meshSlot = meshSlotByLayer.get(i);
      const b = (i * GROUND_COVER_SCATTER_UNIFORM_STRIDE) >> 2;
      sf.set(inputs.viewProjection, b + 0);
      sf[b + 16] = inputs.cameraPosition[0];
      sf[b + 17] = inputs.cameraPosition[1];
      sf[b + 18] = inputs.cameraPosition[2];
      sf[b + 19] = 0;

      sf[b + 20] = surf.originX;
      sf[b + 21] = surf.originZ;
      sf[b + 22] = surf.sizeX;
      sf[b + 23] = surf.sizeZ;

      sf[b + 24] = surf.minHeight;
      sf[b + 25] = surf.maxHeight;
      sf[b + 26] = surf.baseHeight;
      sf[b + 27] = surf.heightMap ? 1.0 : 0.0;

      const snapX = Math.floor(inputs.cameraPosition[0] / l.cellSize);
      const snapZ = Math.floor(inputs.cameraPosition[2] / l.cellSize);
      const gridHalf = Math.min(2048, Math.ceil(l.maxDistance / l.cellSize));
      const gridDim = gridHalf * 2 + 1;
      gridDims.push(gridDim);

      si[b + 28] = snapX;
      si[b + 29] = snapZ;
      si[b + 30] = gridHalf;
      si[b + 31] = gridDim;

      if (meshSlot !== undefined) {
        su[b + 32] = i >>> 0;
        su[b + 33] = meshSlot >>> 0;
        su[b + 34] = (meshSlot * GROUND_COVER_MESH_SLOT_CAPACITY) >>> 0;
        su[b + 35] = GROUND_COVER_MESH_SLOT_CAPACITY >>> 0;
      } else {
        su[b + 32] = i >>> 0;
        su[b + 33] = this.highCapacity >>> 0;
        su[b + 34] = this.lowStart >>> 0;
        su[b + 35] = this.lowCapacity >>> 0;
      }

      su[b + 36] = (surf.heightMap?.width ?? 1) >>> 0;
      su[b + 37] = (surf.heightMap?.height ?? 1) >>> 0;
      su[b + 38] = surf.densityMap ? 1 : 0;
      su[b + 39] = windPadBits;
    }
    this.device.queue.writeBuffer(
      this.scatterUbo!,
      0,
      this.scatterData,
      0,
      activeLayers.length * GROUND_COVER_SCATTER_UNIFORM_STRIDE
    );

    if (bladeLayerIndices.length > 0) {
      encoder.copyBufferToBuffer(this.indirectTemplateBuffer!, 0, this.indirectBuffer!, 0, GROUND_COVER_INDIRECT_BYTES);
    }
    if (meshEntries.length > 0) {
      const tpl = new Uint32Array(MAX_MESH_GROUND_COVER_LAYERS * 5);
      for (const e of meshEntries) {
        const off = e.meshSlot * 5;
        tpl[off + 0] = e.gpu.indexCount;
        tpl[off + 1] = 0;
        tpl[off + 2] = 0;
        tpl[off + 3] = 0;
        tpl[off + 4] = e.meshSlot * GROUND_COVER_MESH_SLOT_CAPACITY;
      }
      this.device.queue.writeBuffer(this.meshIndirectTemplateBuffer!, 0, tpl);
      encoder.copyBufferToBuffer(
        this.meshIndirectTemplateBuffer!,
        0,
        this.meshIndirectBuffer!,
        0,
        GROUND_COVER_MESH_INDIRECT_BYTES
      );
    }

    const g1 = this.device.createBindGroup({
      label: "GroundCover/scatterG1-bg",
      layout: this.scatterG1Layout!,
      entries: [
        { binding: 0, resource: this.surfaceCache.heightView ?? this.fallbackHeightTex!.createView() },
        { binding: 1, resource: this.surfaceCache.densityView ?? this.fallbackDensityTex!.createView() },
        { binding: 2, resource: this.linearSampler! }
      ]
    });

    if (
      (bladeLayerIndices.length > 0 && (!this.scatterPipeline || !this.clampPipeline)) ||
      (meshEntries.length > 0 && (!this.meshScatterPipeline || !this.meshClampPipeline))
    ) {
      return 0;
    }

    const pass = beginNativeComputePass(encoder, SCOPE_GROUND_COVER_SCATTER, {
      label: "Foliage/ground cover scatter"
    });
    pass.setBindGroup(1, g1);

    if (bladeLayerIndices.length > 0) {
      const bladeG0 = this.device.createBindGroup({
        label: "GroundCover/scatterG0-bg",
        layout: this.scatterG0Layout!,
        entries: [
          { binding: 0, resource: { buffer: this.scatterUbo!, offset: 0, size: 160 } },
          { binding: 1, resource: { buffer: this.layersBuffer! } },
          { binding: 2, resource: { buffer: this.instanceBuffer! } },
          { binding: 3, resource: { buffer: this.indirectBuffer! } }
        ]
      });
      pass.setPipeline(this.scatterPipeline!);
      for (const i of bladeLayerIndices) {
        const dim = gridDims[i]!;
        const wg = Math.ceil(dim / 8);
        pass.setBindGroup(0, bladeG0, [i * GROUND_COVER_SCATTER_UNIFORM_STRIDE]);
        pass.dispatchWorkgroups(wg, wg, 1);
      }
      pass.setPipeline(this.clampPipeline!);
      pass.setBindGroup(0, bladeG0, [bladeLayerIndices[0]! * GROUND_COVER_SCATTER_UNIFORM_STRIDE]);
      pass.dispatchWorkgroups(1, 1, 1);
    }

    if (meshEntries.length > 0) {
      const meshG0 = this.device.createBindGroup({
        label: "GroundCover/meshScatterG0-bg",
        layout: this.scatterG0Layout!,
        entries: [
          { binding: 0, resource: { buffer: this.scatterUbo!, offset: 0, size: 160 } },
          { binding: 1, resource: { buffer: this.layersBuffer! } },
          { binding: 2, resource: { buffer: this.meshInstanceBuffer! } },
          { binding: 3, resource: { buffer: this.meshIndirectBuffer! } }
        ]
      });
      pass.setPipeline(this.meshScatterPipeline!);
      for (const e of meshEntries) {
        const dim = gridDims[e.layerIndex]!;
        const wg = Math.ceil(dim / 8);
        pass.setBindGroup(0, meshG0, [e.layerIndex * GROUND_COVER_SCATTER_UNIFORM_STRIDE]);
        pass.dispatchWorkgroups(wg, wg, 1);
      }
      pass.setPipeline(this.meshClampPipeline!);
      pass.setBindGroup(0, meshG0, [meshEntries[0]!.layerIndex * GROUND_COVER_SCATTER_UNIFORM_STRIDE]);
      pass.dispatchWorkgroups(1, 1, 1);
    }

    pass.end();
    return activeLayers.length;
  }

  /**
   * Scope 333: Copies VG depth -> groundCoverDepth (preserving VG depth unpolluted
   * for XeGTAO/GI/HZB), then rasterizes high-LOD & low-LOD Bezier blades with hardware
   * Early-Z into `r32uint` visibility + `groundCoverDepth`.
   */
  encodeVisibility(encoder: GPUCommandEncoder, inputs: GroundCoverVisibilityInputs): void {
    if (this.destroyed) {
      throw new Error("GroundCoverPass is destroyed");
    }
    this.ensureCoreResources(this.instanceCapacity || DEFAULT_GROUND_COVER_MAX_INSTANCES);
    this.ensureSurfaceTextures(inputs.surface);

    const f = this.viewCpu;
    f.set(inputs.viewMatrix, 0);
    f.set(inputs.projectionMatrix, 16);
    f.set(inputs.viewProjection, 32);
    f.set(inputs.inverseViewProjection, 48);
    f.set(inputs.previousView, 64);
    f.set(inputs.previousProjection, 80);
    f[96] = inputs.cameraPosition[0];
    f[97] = inputs.cameraPosition[1];
    f[98] = inputs.cameraPosition[2];
    f[99] = 1.0; // Overwritten on GPU by copyBufferToBuffer from inputs.preExposure
    f[100] = inputs.width;
    f[101] = inputs.height;
    f[102] = 0.0;
    f[103] = 0.0;
    f[104] = inputs.surface.originX;
    f[105] = inputs.surface.originZ;
    f[106] = 1.0 / inputs.surface.sizeX;
    f[107] = 1.0 / inputs.surface.sizeZ;
    f[108] = inputs.hasPreviousCamera ? 1.0 : 0.0;
    f[109] = inputs.surface.albedoMap ? 1.0 : 0.0;
    f[110] = inputs.surface.flatGroundColor[0];
    f[111] = inputs.surface.flatGroundColor[1];
    this.device.queue.writeBuffer(this.viewUbo!, 0, f.buffer, f.byteOffset, f.byteLength);

    this.flatGroundCpu[0] = inputs.surface.flatGroundColor[2];
    this.flatGroundCpu[1] = 0;
    this.flatGroundCpu[2] = 0;
    this.flatGroundCpu[3] = 0;
    this.device.queue.writeBuffer(this.flatGroundUbo!, 0, this.flatGroundCpu);

    encoder.copyBufferToBuffer(
      inputs.preExposure,
      0,
      this.viewUbo!,
      GROUND_COVER_VIEW_EXPOSURE_OFFSET,
      4
    );

    // Copy pure VG depth into groundCoverDepth (~0.04 ms @ 1080p) so VG HZB/XeGTAO/GI stay untouched
    encoder.copyTextureToTexture(
      { texture: inputs.sourceDepth },
      { texture: inputs.depthTarget },
      [inputs.width, inputs.height, 1]
    );

    const windEnabled = inputs.wind !== undefined;
    const vis = this.getOrCreateVisPipelines(windEnabled);
    const g0 = this.device.createBindGroup({
      label: "GroundCover/visG0-bg",
      layout: vis.g0,
      entries: [
        { binding: 0, resource: { buffer: this.viewUbo! } },
        { binding: 1, resource: { buffer: this.instanceBuffer! } },
        { binding: 2, resource: { buffer: this.layersBuffer! } }
      ]
    });
    const g1 =
      windEnabled && vis.g1
        ? this.device.createBindGroup({
            label: "GroundCover/visG1-wind-bg",
            layout: vis.g1,
            entries: [
              { binding: 0, resource: { buffer: inputs.wind!.uniformBuffer } },
              { binding: 1, resource: inputs.wind!.textureView },
              { binding: 2, resource: inputs.wind!.sampler }
            ]
          })
        : undefined;

    const pass = beginNativeRenderPass(encoder, SCOPE_GROUND_COVER_VISIBILITY, {
      label: "Foliage/ground cover visibility",
      colorAttachments: [
        {
          view: inputs.visibilityTarget.createView(),
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0xffffffff, g: 0, b: 0, a: 0 }
        }
      ],
      depthStencilAttachment: {
        view: inputs.depthTarget.createView(),
        depthLoadOp: "load",
        depthStoreOp: "store"
      }
    });
    pass.setViewport(0, 0, inputs.width, inputs.height, 0, 1);
    pass.setScissorRect(0, 0, inputs.width, inputs.height);

    if (this.lastActiveBladeCount > 0 && vis.high !== undefined && vis.low !== undefined) {
      pass.setBindGroup(0, g0);
      if (g1) {
        pass.setBindGroup(1, g1);
      }

      // High-LOD (5-segment curved tapered blades)
      pass.setPipeline(vis.high);
      pass.setIndexBuffer(this.highIndexBuffer!, "uint16");
      pass.drawIndexedIndirect(this.indirectBuffer!, 0);

      // Low-LOD (2-segment curved blades)
      pass.setPipeline(vis.low);
      pass.setIndexBuffer(this.lowIndexBuffer!, "uint16");
      pass.drawIndexedIndirect(this.indirectBuffer!, 20);
    }

    if (this.lastActiveMeshEntries.length > 0 && this.meshInstanceBuffer && this.meshIndirectBuffer) {
      const meshPre = this.getOrCreateMeshPrepassPipeline(windEnabled);
      if (meshPre.pipeline !== undefined) {
      const meshG0 = this.device.createBindGroup({
        label: "GroundCover/meshPreG0-bg",
        layout: meshPre.g0,
        entries: [
          { binding: 0, resource: { buffer: this.viewUbo! } },
          { binding: 1, resource: { buffer: this.meshInstanceBuffer } },
          { binding: 2, resource: { buffer: this.layersBuffer! } }
        ]
      });
      const meshG2 =
        windEnabled && meshPre.g2
          ? this.device.createBindGroup({
              label: "GroundCover/meshPreG2-wind-bg",
              layout: meshPre.g2,
              entries: [
                { binding: 0, resource: { buffer: inputs.wind!.uniformBuffer } },
                { binding: 1, resource: inputs.wind!.textureView },
                { binding: 2, resource: inputs.wind!.sampler }
              ]
            })
          : undefined;
      pass.setPipeline(meshPre.pipeline);
      pass.setBindGroup(0, meshG0);
      if (meshG2) {
        pass.setBindGroup(2, meshG2);
      }
      for (const e of this.lastActiveMeshEntries) {
        const meshG1 = this.device.createBindGroup({
          label: "GroundCover/meshPreG1-mat-bg",
          layout: meshPre.g1,
          entries: [
            { binding: 0, resource: e.gpu.albedoView },
            { binding: 1, resource: this.anisoSampler! },
            { binding: 2, resource: { buffer: e.gpu.matUbo } }
          ]
        });
        pass.setBindGroup(1, meshG1);
        pass.setVertexBuffer(0, e.gpu.vertexBuffer);
        pass.setIndexBuffer(e.gpu.indexBuffer, e.gpu.indexFormat);
        pass.drawIndexedIndirect(this.meshIndirectBuffer, e.meshSlot * 20);
      }
      }
    }
    pass.end();
  }

  /**
   * Scope 335: 1x zero-overdraw shade for surviving Channel B ground-cover pixels
   * (Deferred Compute for procedural blades + temporal seed, and Equal-Depth PBR Render Pass
   * for GPU-scattered authored 3D ground-cover meshes).
   */
  encodeShade(encoder: GPUCommandEncoder, inputs: GroundCoverShadeInputs): void {
    if (this.destroyed) {
      throw new Error("GroundCoverPass is destroyed");
    }
    const useVsm = inputs.vsmFilter !== null && inputs.physicalSun;
    const temporal = inputs.temporal !== undefined;
    const windEnabled = inputs.wind !== undefined;
    const sunShadowMask = inputs.sunShadowMaskTexture !== undefined;
    const surfaceWeather =
      inputs.surfaceWeather === true &&
      inputs.lightingEntries.some((e) => e.binding === FOLIAGE_WEATHER_UNIFORM_BINDING);

    if (this.lastActiveBladeCount > 0 || (temporal && this.lastActiveMeshEntries.length > 0)) {
      const variant = this.getOrCreateShadeVariant(
        useVsm && !sunShadowMask ? inputs.vsmFilter : null,
        temporal,
        inputs.physicalSun,
        inputs.hasLights,
        windEnabled,
        sunShadowMask,
        surfaceWeather
      );
      if (variant.pipeline !== undefined) {

      const g0Entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: this.viewUbo! } },
        { binding: 1, resource: { buffer: this.instanceBuffer! } },
        { binding: 2, resource: { buffer: this.layersBuffer! } },
        { binding: 3, resource: inputs.visibilityTarget.createView() },
        { binding: 4, resource: this.surfaceCache.albedoView ?? this.fallbackAlbedoTex!.createView() },
        { binding: 5, resource: this.linearSampler! },
        { binding: 6, resource: { buffer: this.flatGroundUbo! } },
        { binding: 7, resource: inputs.depthTarget.createView({ aspect: "depth-only" }) }
      ];
      if (sunShadowMask && inputs.sunShadowMaskTexture) {
        g0Entries.push({ binding: 8, resource: inputs.sunShadowMaskTexture.createView() });
      }
      const g0 = this.device.createBindGroup({
        label: "GroundCover/shadeG0-bg",
        layout: variant.group0Layout,
        entries: g0Entries
      });

      const filteredLighting: GPUBindGroupEntry[] = [];
      for (const entry of inputs.lightingEntries) {
        if (variant.requiredLightingBindings.has(entry.binding)) {
          filteredLighting.push(entry);
        }
      }
      const g1 = this.device.createBindGroup({
        label: "GroundCover/shadeG1-bg",
        layout: variant.group1Layout,
        entries: filteredLighting
      });

      const g2Entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: inputs.colorTarget.createView() }
      ];
      if (inputs.temporal) {
        g2Entries.push(
          { binding: 1, resource: inputs.temporal.seedTarget.createView() },
          { binding: 2, resource: inputs.temporal.responseTarget.createView() },
          { binding: 3, resource: inputs.temporal.identityTarget.createView() }
        );
      }
      const g2 = this.device.createBindGroup({
        label: "GroundCover/shadeG2-bg",
        layout: variant.group2Layout,
        entries: g2Entries
      });

      const g3 =
        windEnabled && variant.group3Layout
          ? this.device.createBindGroup({
              label: "GroundCover/shadeG3-wind-bg",
              layout: variant.group3Layout,
              entries: [
                { binding: 0, resource: { buffer: inputs.wind!.uniformBuffer } },
                { binding: 1, resource: inputs.wind!.textureView },
                { binding: 2, resource: inputs.wind!.sampler }
              ]
            })
          : undefined;

      const pass = beginNativeComputePass(encoder, SCOPE_GROUND_COVER_SHADE, {
        label: "Foliage/ground cover deferred shade"
      });
      pass.setPipeline(variant.pipeline);
      pass.setBindGroup(0, g0);
      pass.setBindGroup(1, g1);
      pass.setBindGroup(2, g2);
      if (g3) {
        pass.setBindGroup(3, g3);
      }
      pass.dispatchWorkgroups(Math.ceil(inputs.width / 8), Math.ceil(inputs.height / 8), 1);
      pass.end();
      }
    }

    if (this.lastActiveMeshEntries.length > 0 && this.meshInstanceBuffer && this.meshIndirectBuffer) {
      const meshVariant = this.getOrCreateMeshShadeVariant(
        useVsm && !sunShadowMask ? inputs.vsmFilter : null,
        inputs.physicalSun,
        inputs.hasLights,
        windEnabled,
        sunShadowMask,
        surfaceWeather
      );
      if (meshVariant.pipeline === undefined) {
        return;
      }
      const mg0Entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: this.viewUbo! } },
        { binding: 1, resource: { buffer: this.meshInstanceBuffer } },
        { binding: 2, resource: { buffer: this.layersBuffer! } },
        { binding: 3, resource: this.surfaceCache.albedoView ?? this.fallbackAlbedoTex!.createView() },
        { binding: 4, resource: this.linearSampler! },
        { binding: 5, resource: { buffer: this.flatGroundUbo! } }
      ];
      if (sunShadowMask && inputs.sunShadowMaskTexture) {
        mg0Entries.push({ binding: 6, resource: inputs.sunShadowMaskTexture.createView() });
      }
      const mg0 = this.device.createBindGroup({
        label: "GroundCover/meshShadeG0-bg",
        layout: meshVariant.group0Layout,
        entries: mg0Entries
      });

      const filteredLighting: GPUBindGroupEntry[] = [];
      for (const entry of inputs.lightingEntries) {
        if (meshVariant.requiredLightingBindings.has(entry.binding)) {
          filteredLighting.push(entry);
        }
      }
      const mg1 = this.device.createBindGroup({
        label: "GroundCover/meshShadeG1-bg",
        layout: meshVariant.group1Layout,
        entries: filteredLighting
      });

      const mg3 =
        windEnabled && meshVariant.group3Layout
          ? this.device.createBindGroup({
              label: "GroundCover/meshShadeG3-wind-bg",
              layout: meshVariant.group3Layout,
              entries: [
                { binding: 0, resource: { buffer: inputs.wind!.uniformBuffer } },
                { binding: 1, resource: inputs.wind!.textureView },
                { binding: 2, resource: inputs.wind!.sampler }
              ]
            })
          : undefined;

      const pass = beginNativeRenderPass(encoder, SCOPE_GROUND_COVER_SHADE, {
        label: "Foliage/ground cover mesh shade",
        colorAttachments: [
          {
            view: inputs.colorTarget.createView(),
            loadOp: "load",
            storeOp: "store"
          }
        ],
        depthStencilAttachment: {
          view: inputs.depthTarget.createView(),
          depthLoadOp: "load",
          depthStoreOp: "store"
        }
      });
      pass.setViewport(0, 0, inputs.width, inputs.height, 0, 1);
      pass.setScissorRect(0, 0, inputs.width, inputs.height);
      pass.setPipeline(meshVariant.pipeline);
      pass.setBindGroup(0, mg0);
      pass.setBindGroup(1, mg1);
      if (mg3) {
        pass.setBindGroup(3, mg3);
      }
      for (const e of this.lastActiveMeshEntries) {
        const mg2 = this.device.createBindGroup({
          label: "GroundCover/meshShadeG2-mat-bg",
          layout: meshVariant.group2Layout,
          entries: [
            { binding: 0, resource: e.gpu.albedoView },
            { binding: 1, resource: e.gpu.normalView },
            { binding: 2, resource: this.anisoSampler! },
            { binding: 3, resource: { buffer: e.gpu.matUbo } }
          ]
        });
        pass.setBindGroup(2, mg2);
        pass.setVertexBuffer(0, e.gpu.vertexBuffer);
        pass.setIndexBuffer(e.gpu.indexBuffer, e.gpu.indexFormat);
        pass.drawIndexedIndirect(this.meshIndirectBuffer, e.meshSlot * 20);
      }
      pass.end();
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.releaseSurfaceCache();
    this.instanceBuffer?.destroy();
    if (this.instanceHandle !== undefined) {
      this.accounting?.destroyed(this.instanceHandle);
      this.instanceHandle = undefined;
    }
    this.indirectBuffer?.destroy();
    this.indirectTemplateBuffer?.destroy();
    this.meshInstanceBuffer?.destroy();
    this.meshIndirectBuffer?.destroy();
    this.meshIndirectTemplateBuffer?.destroy();
    this.fallbackNormalTex?.destroy();
    for (const obj of this.ownedMeshObjects) {
      obj.destroy();
    }
    this.ownedMeshObjects.length = 0;
    this.layersBuffer?.destroy();
    this.scatterUbo?.destroy();
    this.viewUbo?.destroy();
    this.flatGroundUbo?.destroy();
    this.highIndexBuffer?.destroy();
    this.lowIndexBuffer?.destroy();
    this.fallbackHeightTex?.destroy();
    this.fallbackDensityTex?.destroy();
    this.fallbackAlbedoTex?.destroy();
    for (const h of this.handles) {
      this.accounting?.destroyed(h);
    }
    this.handles.length = 0;
    this.visPipelines.clear();
    this.shadeVariants.clear();
    this.meshPrepassPipelines.clear();
    this.meshShadeVariants.clear();
    this.lastActiveMeshEntries = [];
  }
}

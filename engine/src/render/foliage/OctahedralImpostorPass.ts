import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import { NATIVE_TEMPORAL_SEED_FORMAT } from "../../gpu/FinalPixelAbi.js";
import { beginNativeComputePass, beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import { PHYSICAL_ATMOSPHERE_UNIFORM_BYTES } from "../environment/PhysicalEnvironmentState.js";
import { foliageWeatherLayoutEntry, FOLIAGE_WEATHER_UNIFORM_BINDING } from "../../shaders/foliage/foliage_weather.js";
import {
  IMPOSTOR_PREPARE_INDIRECT_WGSL,
  IMPOSTOR_VIEW_EXPOSURE_OFFSET,
  IMPOSTOR_VIEW_UNIFORM_BYTES,
  IMPOSTOR_VISIBILITY_RASTER_WGSL,
  IMPOSTOR_VSM_SHADOW_CULL_WGSL,
  IMPOSTOR_VSM_SHADOW_RASTER_WGSL,
  octahedralImpostorShadeWgsl
} from "../../shaders/foliage/octahedral_impostor.js";
import type { OctahedralImpostorAtlasBindings } from "./OctahedralImpostorAtlas.js";

const SCOPE_IMPOSTOR_VIS_RASTER = 329;
const SCOPE_IMPOSTOR_PREPARE = 330;
const SCOPE_IMPOSTOR_DEFERRED_SHADE = 331;
const SCOPE_IMPOSTOR_VSM_RASTER = 336;
const MAX_IMPOSTOR_SHADOW_PAIRS = 262144;

export interface ImpostorVsmShadowInputs {
  readonly vsmConstants: GPUBuffer;
  readonly allocation: GPUBuffer;
  readonly sourceInstances: GPUBuffer;
  readonly activeSlots: GPUBuffer;
  readonly instanceCount: number;
  readonly atlas: OctahedralImpostorAtlasBindings;
  readonly cameraPosition: readonly [number, number, number];
  readonly alphaTestedShadowMaxDistance: number;
  readonly separatedStaticDynamic: boolean;
  readonly atlasDimension: number;
  readonly atlasHeight?: number;
  readonly targetAtlasView: GPUTextureView;
}

export interface ImpostorPrepareIndirectInputs {
  readonly visibleImpostors: GPUBuffer;
  readonly indirectArgs: GPUBuffer;
  readonly nextBitmap: GPUBuffer;
  readonly maxInstances: number;
  readonly bitmapWords: number;
}

export interface ImpostorRenderInputs {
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
  readonly frameIndex: number;
  readonly worldToUnit: number;
  readonly preExposure: GPUBuffer;
  readonly sourceInstances: GPUBuffer;
  readonly visibleImpostors: GPUBuffer;
  readonly indirectArgs: GPUBuffer;
  readonly atlas: OctahedralImpostorAtlasBindings;
  readonly lightingEntries: readonly GPUBindGroupEntry[];
  readonly hasLights: boolean;
  readonly physicalSun: boolean;
  readonly vsmFilter: VsmFilterMode | null;
  readonly surfaceWeather?: boolean;
  readonly visibilityTarget: GPUTexture;
  readonly depthTarget: GPUTexture;
  readonly colorTarget: GPUTexture;
  readonly temporal?: {
    readonly seedTarget: GPUTexture;
    readonly responseTarget: GPUTexture;
    readonly identityTarget: GPUTexture;
  };
  readonly alphaCutoff?: number;
  readonly depthParallaxScale?: number;
  readonly mipBias?: number;
  readonly debugOverlay?: boolean;
}

interface ShadePipelineVariant {
  pipeline?: GPUComputePipeline;
  ready?: Promise<void>;
  readonly group0Layout: GPUBindGroupLayout;
  readonly group1Layout: GPUBindGroupLayout;
  readonly group2Layout: GPUBindGroupLayout;
  readonly requiredLightingBindings: ReadonlySet<number>;
}

/**
 * Lazy GPU pass owner for M2 Visibility-Buffer Octahedral Impostors:
 * - Scope 330: GPU indirect draw args + 1-bit hysteresis bitmap prepare.
 * - Scope 329: Single drawIndexedIndirect Visibility Raster (r32uint 4 B/sample + reverse-Z depth).
 * - Scope 331: 1x Deferred Compute Shade (0 overdraw on VSM 13-tap, IBL, Filament SSS,
 *   TemporalSeed, and direct identity write; 4/4 storage textures, 5/8 storage buffers).
 *
 * Allocates 0 GPU bytes until invoked on a scene with active impostors (V5 zero-tax).
 */
export class OctahedralImpostorPass {
  private readonly handles: ResourceHandle[] = [];
  private destroyed = false;

  // Scope 330: indirect prepare + hysteresis bitmap stamp
  private prepareUbo: GPUBuffer | undefined;
  private prepareLayout: GPUBindGroupLayout | undefined;
  private prepareQueued = false;
  private prepareReady: Promise<void> | undefined;
  private writeArgsPipe: GPUComputePipeline | undefined;
  private stampBitmapPipe: GPUComputePipeline | undefined;

  // Scope 329: visibility raster (single fixed pipeline)
  private indexBuffer: GPUBuffer | undefined;
  private viewUbo: GPUBuffer | undefined;
  private readonly viewCpu = new Float32Array(IMPOSTOR_VIEW_UNIFORM_BYTES / 4);
  private visGroup0Layout: GPUBindGroupLayout | undefined;
  private visGroup1Layout: GPUBindGroupLayout | undefined;
  private visQueued = false;
  private visReady: Promise<void> | undefined;
  private visPipeline: GPURenderPipeline | undefined;

  // Scope 331: 1x deferred compute shade variants
  private readonly shadeVariants = new Map<string, ShadePipelineVariant>();

  // VSM shadow caster resources (strictly lazy; 0 B on non-impostor scenes)
  private shadowCfgUbo: GPUBuffer | undefined;
  private shadowPairsBuf: GPUBuffer | undefined;
  private shadowIndirectBuf: GPUBuffer | undefined;
  private shadowCullLayout: GPUBindGroupLayout | undefined;
  private shadowQueued = false;
  private shadowReady: Promise<void> | undefined;
  private shadowCullPipe: GPUComputePipeline | undefined;
  private shadowClampPipe: GPUComputePipeline | undefined;
  private shadowRasterG0Layout: GPUBindGroupLayout | undefined;
  private shadowRasterG1Layout: GPUBindGroupLayout | undefined;
  private shadowRasterPipe: GPURenderPipeline | undefined;
  private readonly shadowCfgCpu = new ArrayBuffer(32);

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  async preparePipelines(options: {
    readonly vsmFilter: VsmFilterMode | null;
    readonly temporal: boolean;
    readonly physicalSun: boolean;
    readonly hasLights: boolean;
    readonly surfaceWeather: boolean;
    readonly shadows?: boolean;
  }): Promise<void> {
    if (this.destroyed) return;
    this.ensurePrepareResources();
    this.ensureVisibilityResources();
    const shade = this.getOrCreateShadeVariant(
      options.vsmFilter,
      options.temporal,
      options.physicalSun,
      options.hasLights,
      options.surfaceWeather
    );
    const jobs: Promise<void>[] = [];
    if (this.prepareReady) jobs.push(this.prepareReady);
    if (this.visReady) jobs.push(this.visReady);
    if (shade.ready) jobs.push(shade.ready);
    if (options.shadows) {
      this.ensureVsmShadowResources();
      if (this.shadowReady) jobs.push(this.shadowReady);
    }
    await Promise.all(jobs);
  }

  encodePrepareIndirect(encoder: GPUCommandEncoder, inputs: ImpostorPrepareIndirectInputs): void {
    if (this.destroyed) {
      throw new Error("OctahedralImpostorPass is destroyed");
    }
    this.ensurePrepareResources();
    encoder.clearBuffer(inputs.nextBitmap, 0, inputs.bitmapWords * 4);
    if (!this.writeArgsPipe || !this.stampBitmapPipe) {
      return;
    }
    const prepData = new Uint32Array([
      inputs.maxInstances >>> 0,
      inputs.bitmapWords >>> 0,
      0,
      0
    ]);
    this.device.queue.writeBuffer(this.prepareUbo!, 0, prepData);

    const bg = this.device.createBindGroup({
      label: "OctahedralImpostorPass/prepareBg",
      layout: this.prepareLayout!,
      entries: [
        { binding: 0, resource: { buffer: this.prepareUbo! } },
        { binding: 1, resource: { buffer: inputs.visibleImpostors } },
        { binding: 2, resource: { buffer: inputs.indirectArgs } },
        { binding: 3, resource: { buffer: inputs.nextBitmap } }
      ]
    });

    const pass = beginNativeComputePass(encoder, SCOPE_IMPOSTOR_PREPARE, {
      label: "Foliage/impostor indirect prepare"
    });
    pass.setBindGroup(0, bg);
    pass.setPipeline(this.writeArgsPipe!);
    pass.dispatchWorkgroups(1, 1, 1);

    const stampGroups = Math.max(1, Math.ceil(inputs.maxInstances / 64));
    pass.setPipeline(this.stampBitmapPipe!);
    pass.dispatchWorkgroups(stampGroups, 1, 1);
    pass.end();
  }

  /**
   * Executes Scope 329 (Visibility Raster into r32uint + reverse-Z depth) immediately
   * followed by Scope 331 (1x Deferred Compute Shade directly into HDR, seed, response, identity).
   */
  encodeRender(encoder: GPUCommandEncoder, inputs: ImpostorRenderInputs): void {
    if (this.destroyed) {
      throw new Error("OctahedralImpostorPass is destroyed");
    }
    this.ensureVisibilityResources();
    const useVsm = inputs.vsmFilter !== null && inputs.physicalSun;
    const temporal = inputs.temporal !== undefined;
    const surfaceWeather =
      inputs.surfaceWeather === true &&
      inputs.lightingEntries.some((e) => e.binding === FOLIAGE_WEATHER_UNIFORM_BINDING);
    const variant = this.getOrCreateShadeVariant(
      useVsm ? inputs.vsmFilter : null,
      temporal,
      inputs.physicalSun,
      inputs.hasLights,
      surfaceWeather
    );
    if (!this.visPipeline || !variant.pipeline) {
      return;
    }

    // Pack 432-byte ImpostorViewUniform (6 mat4x4f + 3 vec4f).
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
    f[102] = inputs.alphaCutoff ?? 0.0;
    f[103] = inputs.depthParallaxScale ?? 1.0;
    f[104] = inputs.worldToUnit;
    f[105] = inputs.frameIndex;
    f[106] = (inputs.hasPreviousCamera ? 1.0 : 0.0) + (inputs.debugOverlay ? 2.0 : 0.0);
    f[107] = inputs.mipBias ?? 0.0;

    this.device.queue.writeBuffer(this.viewUbo!, 0, f.buffer, f.byteOffset, f.byteLength);
    encoder.copyBufferToBuffer(
      inputs.preExposure,
      0,
      this.viewUbo!,
      IMPOSTOR_VIEW_EXPOSURE_OFFSET,
      4
    );

    // -----------------------------------------------------------------------
    // Pass 1 (Scope 329): Visibility Raster (r32uint 4 B/px + reverse-Z depth)
    // -----------------------------------------------------------------------
    const visView = inputs.visibilityTarget.createView();
    const depthView = inputs.depthTarget.createView();
    const visG0 = this.device.createBindGroup({
      label: "OctahedralImpostorPass/visG0",
      layout: this.visGroup0Layout!,
      entries: [
        { binding: 0, resource: { buffer: this.viewUbo! } },
        { binding: 1, resource: { buffer: inputs.sourceInstances } },
        { binding: 2, resource: { buffer: inputs.visibleImpostors } },
        { binding: 3, resource: { buffer: inputs.atlas.geometryToLayerBuffer } },
        { binding: 4, resource: { buffer: inputs.atlas.metaBuffer } }
      ]
    });
    const visG1 = this.device.createBindGroup({
      label: "OctahedralImpostorPass/visG1",
      layout: this.visGroup1Layout!,
      entries: [
        { binding: 0, resource: inputs.atlas.albedoAlphaView },
        { binding: 1, resource: inputs.atlas.normalDepthView },
        { binding: 2, resource: inputs.atlas.sampler }
      ]
    });
    const visPass = beginNativeRenderPass(encoder, SCOPE_IMPOSTOR_VIS_RASTER, {
      label: "Foliage/octahedral impostors",
      colorAttachments: [
        {
          view: visView,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 0 }
        }
      ],
      depthStencilAttachment: {
        view: depthView,
        depthLoadOp: "load",
        depthStoreOp: "store"
      }
    });
    visPass.setViewport(0, 0, inputs.width, inputs.height, 0, 1);
    visPass.setScissorRect(0, 0, inputs.width, inputs.height);
    visPass.setPipeline(this.visPipeline!);
    visPass.setBindGroup(0, visG0);
    visPass.setBindGroup(1, visG1);
    visPass.setIndexBuffer(this.indexBuffer!, "uint16");
    visPass.drawIndexedIndirect(inputs.indirectArgs, 0);
    visPass.end();

    // -----------------------------------------------------------------------
    // Pass 2 (Scope 331): 1x Deferred Compute Shade (0 overdraw, 0 re-march)
    // -----------------------------------------------------------------------
    const shadeG0 = this.device.createBindGroup({
      label: "OctahedralImpostorPass/shadeG0",
      layout: variant.group0Layout,
      entries: [
        { binding: 0, resource: { buffer: this.viewUbo! } },
        { binding: 1, resource: { buffer: inputs.sourceInstances } },
        { binding: 2, resource: { buffer: inputs.atlas.geometryToLayerBuffer } },
        { binding: 3, resource: { buffer: inputs.atlas.metaBuffer } },
        { binding: 4, resource: visView },
        { binding: 5, resource: depthView }
      ]
    });

    const filteredLighting: GPUBindGroupEntry[] = [];
    for (const entry of inputs.lightingEntries) {
      if (variant.requiredLightingBindings.has(entry.binding)) {
        filteredLighting.push(entry);
      }
    }
    const shadeG1 = this.device.createBindGroup({
      label: "OctahedralImpostorPass/shadeG1",
      layout: variant.group1Layout,
      entries: filteredLighting
    });

    const g2Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: inputs.atlas.albedoAlphaView },
      { binding: 1, resource: inputs.atlas.normalDepthView },
      { binding: 2, resource: inputs.atlas.ormSssView },
      { binding: 3, resource: inputs.atlas.sampler },
      { binding: 4, resource: inputs.colorTarget.createView() },
      { binding: 8, resource: inputs.atlas.canopyVisView }
    ];
    if (inputs.temporal) {
      g2Entries.push(
        { binding: 5, resource: inputs.temporal.seedTarget.createView() },
        { binding: 6, resource: inputs.temporal.responseTarget.createView() },
        { binding: 7, resource: inputs.temporal.identityTarget.createView() }
      );
    }
    const shadeG2 = this.device.createBindGroup({
      label: "OctahedralImpostorPass/shadeG2",
      layout: variant.group2Layout,
      entries: g2Entries
    });

    const shadePass = beginNativeComputePass(encoder, SCOPE_IMPOSTOR_DEFERRED_SHADE, {
      label: "Foliage/impostor deferred shade"
    });
    shadePass.setPipeline(variant.pipeline);
    shadePass.setBindGroup(0, shadeG0);
    shadePass.setBindGroup(1, shadeG1);
    shadePass.setBindGroup(2, shadeG2);
    shadePass.dispatchWorkgroups(Math.ceil(inputs.width / 8), Math.ceil(inputs.height / 8), 1);
    shadePass.end();
  }

  /**
   * GPU-driven sun-aligned Octahedral Impostor VSM shadow rasterization.
   * Culls active HasImpostor trees against only this frame's static-dirty VSM pages
   * and writes 1-tap alpha-tested reverse-Z surface depths into staticAtlasDepth / atlasDepth.
   */
  encodeVsmShadows(encoder: GPUCommandEncoder, inputs: ImpostorVsmShadowInputs): void {
    if (this.destroyed) {
      throw new Error("OctahedralImpostorPass is destroyed");
    }
    if (inputs.instanceCount <= 0) {
      return;
    }
    this.ensureVisibilityResources();
    this.ensureVsmShadowResources();

    const f32 = new Float32Array(this.shadowCfgCpu, 0, 4);
    f32[0] = inputs.cameraPosition[0];
    f32[1] = inputs.cameraPosition[1];
    f32[2] = inputs.cameraPosition[2];
    f32[3] = inputs.alphaTestedShadowMaxDistance;
    const u32 = new Uint32Array(this.shadowCfgCpu, 16, 4);
    u32[0] = inputs.instanceCount >>> 0;
    u32[1] = MAX_IMPOSTOR_SHADOW_PAIRS >>> 0;
    u32[2] = inputs.separatedStaticDynamic ? 1 : 0;
    u32[3] = 0;
    this.device.queue.writeBuffer(this.shadowCfgUbo!, 0, this.shadowCfgCpu, 0, 32);
    encoder.clearBuffer(this.shadowIndirectBuf!, 0, 20);

    const cullBg = this.device.createBindGroup({
      label: "OctahedralImpostorPass/vsmShadowCullBg",
      layout: this.shadowCullLayout!,
      entries: [
        { binding: 0, resource: { buffer: inputs.vsmConstants } },
        { binding: 1, resource: { buffer: this.shadowCfgUbo! } },
        { binding: 2, resource: { buffer: inputs.allocation } },
        { binding: 3, resource: { buffer: inputs.sourceInstances } },
        { binding: 4, resource: { buffer: inputs.atlas.geometryToLayerBuffer } },
        { binding: 5, resource: { buffer: inputs.atlas.metaBuffer } },
        { binding: 6, resource: { buffer: this.shadowPairsBuf! } },
        { binding: 7, resource: { buffer: this.shadowIndirectBuf! } },
        { binding: 8, resource: { buffer: inputs.activeSlots } }
      ]
    });
    if (!this.shadowCullPipe || !this.shadowClampPipe || !this.shadowRasterPipe) {
      return;
    }

    const cullGroups = Math.min(65535, Math.max(1, Math.ceil(inputs.instanceCount / 64)));
    const cullPass = beginNativeComputePass(encoder, SCOPE_IMPOSTOR_PREPARE, {
      label: "VSM/impostor shadow page cull"
    });
    cullPass.setBindGroup(0, cullBg);
    cullPass.setPipeline(this.shadowCullPipe!);
    cullPass.dispatchWorkgroups(cullGroups, 1, 1);
    cullPass.setPipeline(this.shadowClampPipe!);
    cullPass.dispatchWorkgroups(1, 1, 1);
    cullPass.end();

    const rasterG0 = this.device.createBindGroup({
      label: "OctahedralImpostorPass/vsmShadowRasterG0",
      layout: this.shadowRasterG0Layout!,
      entries: [
        { binding: 0, resource: { buffer: inputs.vsmConstants } },
        { binding: 1, resource: { buffer: inputs.allocation } },
        { binding: 2, resource: { buffer: inputs.sourceInstances } },
        { binding: 3, resource: { buffer: inputs.atlas.geometryToLayerBuffer } },
        { binding: 4, resource: { buffer: inputs.atlas.metaBuffer } },
        { binding: 5, resource: { buffer: this.shadowPairsBuf! } }
      ]
    });
    const rasterG1 = this.device.createBindGroup({
      label: "OctahedralImpostorPass/vsmShadowRasterG1",
      layout: this.shadowRasterG1Layout!,
      entries: [
        { binding: 0, resource: inputs.atlas.albedoAlphaView },
        { binding: 1, resource: inputs.atlas.normalDepthView },
        { binding: 2, resource: inputs.atlas.sampler }
      ]
    });

    const renderInto = (depthView: GPUTextureView, label: string): void => {
      const rp = beginNativeRenderPass(encoder, SCOPE_IMPOSTOR_VSM_RASTER, {
        label,
        colorAttachments: [],
        depthStencilAttachment: {
          view: depthView,
          depthLoadOp: "load",
          depthStoreOp: "store"
        }
      });
      const atlasW = inputs.atlasDimension;
      const atlasH = inputs.atlasHeight ?? inputs.atlasDimension;
      rp.setViewport(0, 0, atlasW, atlasH, 0, 1);
      rp.setScissorRect(0, 0, atlasW, atlasH);
      rp.setPipeline(this.shadowRasterPipe!);
      rp.setBindGroup(0, rasterG0);
      rp.setBindGroup(1, rasterG1);
      rp.setIndexBuffer(this.indexBuffer!, "uint16");
      rp.drawIndexedIndirect(this.shadowIndirectBuf!, 0);
      rp.end();
    };

    renderInto(inputs.targetAtlasView, "VSM/impostor shadows");
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.prepareUbo?.destroy();
    this.indexBuffer?.destroy();
    this.viewUbo?.destroy();
    this.shadowCfgUbo?.destroy();
    this.shadowPairsBuf?.destroy();
    this.shadowIndirectBuf?.destroy();
    for (const h of this.handles) {
      this.accounting?.destroyed(h);
    }
    this.handles.length = 0;
    this.shadeVariants.clear();
    this.prepareUbo = undefined;
    this.indexBuffer = undefined;
    this.viewUbo = undefined;
    this.prepareLayout = undefined;
    this.writeArgsPipe = undefined;
    this.stampBitmapPipe = undefined;
    this.visGroup0Layout = undefined;
    this.visGroup1Layout = undefined;
    this.visPipeline = undefined;
    this.shadowCfgUbo = undefined;
    this.shadowPairsBuf = undefined;
    this.shadowIndirectBuf = undefined;
    this.shadowCullLayout = undefined;
    this.shadowCullPipe = undefined;
    this.shadowClampPipe = undefined;
    this.shadowRasterG0Layout = undefined;
    this.shadowRasterG1Layout = undefined;
    this.shadowRasterPipe = undefined;
  }

  private ensurePrepareResources(): void {
    if (this.prepareQueued) return;
    this.prepareQueued = true;
    this.prepareUbo = this.device.createBuffer({
      label: "OctahedralImpostorPass/prepareUbo",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const h = this.accounting?.created(
      {
        kind: "buffer",
        category: "resident",
        owner: "OctahedralImpostorPass",
        bytes: 16,
        label: "OctahedralImpostorPass/prepareUbo"
      },
      this.prepareUbo
    );
    if (h) this.handles.push(h);

    this.prepareLayout = this.device.createBindGroupLayout({
      label: "OctahedralImpostorPass/prepareBgl",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 16 } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const layout = this.device.createPipelineLayout({
      label: "OctahedralImpostorPass/prepareLayout",
      bindGroupLayouts: [this.prepareLayout]
    });
    const mod = this.device.createShaderModule({
      label: "OctahedralImpostorPass/prepareShader",
      code: IMPOSTOR_PREPARE_INDIRECT_WGSL
    });
    const queue = PipelineCompilationQueue.forDevice(this.device);
    const writeArgsJob = queue
      .run(
        () =>
          this.device.createComputePipelineAsync({
            label: "OctahedralImpostorPass/writeArgs",
            layout,
            compute: { module: mod, entryPoint: "write_args" }
          }),
        "OctahedralImpostorPass/writeArgs",
        PipelineCompilationPriority.Material
      )
      .then((p) => {
        if (!this.destroyed) this.writeArgsPipe = p;
      });
    const stampBitmapJob = queue
      .run(
        () =>
          this.device.createComputePipelineAsync({
            label: "OctahedralImpostorPass/stampBitmap",
            layout,
            compute: { module: mod, entryPoint: "stamp_bitmap" }
          }),
        "OctahedralImpostorPass/stampBitmap",
        PipelineCompilationPriority.Material
      )
      .then((p) => {
        if (!this.destroyed) this.stampBitmapPipe = p;
      });
    this.prepareReady = Promise.all([writeArgsJob, stampBitmapJob]).then(() => undefined);
    void this.prepareReady.catch(() => undefined);
  }

  private ensureVisibilityResources(): void {
    if (this.visQueued) return;
    this.visQueued = true;
    // 6-triangle fan for the 8-vertex circumscribed regular octagon (36 bytes, 4-byte aligned).
    const indices = new Uint16Array([
      0, 1, 2,
      0, 2, 3,
      0, 3, 4,
      0, 4, 5,
      0, 5, 6,
      0, 6, 7
    ]);
    this.indexBuffer = this.device.createBuffer({
      label: "OctahedralImpostorPass/octagonIndices",
      size: indices.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST
    });
    this.device.queue.writeBuffer(this.indexBuffer, 0, indices);
    const hIdx = this.accounting?.created(
      {
        kind: "buffer",
        category: "resident",
        owner: "OctahedralImpostorPass",
        bytes: indices.byteLength,
        label: "OctahedralImpostorPass/octagonIndices"
      },
      this.indexBuffer
    );
    if (hIdx) this.handles.push(hIdx);

    this.viewUbo = this.device.createBuffer({
      label: "OctahedralImpostorPass/viewUniform",
      size: IMPOSTOR_VIEW_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const hUbo = this.accounting?.created(
      {
        kind: "buffer",
        category: "resident",
        owner: "OctahedralImpostorPass",
        bytes: IMPOSTOR_VIEW_UNIFORM_BYTES,
        label: "OctahedralImpostorPass/viewUniform"
      },
      this.viewUbo
    );
    if (hUbo) this.handles.push(hUbo);

    const VF = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const V = GPUShaderStage.VERTEX;
    const F = GPUShaderStage.FRAGMENT;
    this.visGroup0Layout = this.device.createBindGroupLayout({
      label: "OctahedralImpostorPass/visG0Layout",
      entries: [
        { binding: 0, visibility: VF, buffer: { type: "uniform", minBindingSize: IMPOSTOR_VIEW_UNIFORM_BYTES } },
        { binding: 1, visibility: V, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: V, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: V, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: VF, buffer: { type: "read-only-storage" } }
      ]
    });
    this.visGroup1Layout = this.device.createBindGroupLayout({
      label: "OctahedralImpostorPass/visG1Layout",
      entries: [
        { binding: 0, visibility: F, texture: { sampleType: "float", viewDimension: "2d-array" } },
        { binding: 1, visibility: F, texture: { sampleType: "float", viewDimension: "2d-array" } },
        { binding: 2, visibility: F, sampler: { type: "filtering" } }
      ]
    });
    const visLayout = this.device.createPipelineLayout({
      label: "OctahedralImpostorPass/visLayout",
      bindGroupLayouts: [this.visGroup0Layout, this.visGroup1Layout]
    });
    const visMod = this.device.createShaderModule({
      label: "OctahedralImpostorPass/visShader",
      code: IMPOSTOR_VISIBILITY_RASTER_WGSL
    });
    this.visReady = PipelineCompilationQueue.forDevice(this.device)
      .run(
        () =>
          this.device.createRenderPipelineAsync({
            label: "OctahedralImpostorPass/visPipe",
            layout: visLayout,
            vertex: { module: visMod, entryPoint: "vs_impostor_vis" },
            fragment: {
              module: visMod,
              entryPoint: "fs_impostor_vis",
              targets: [{ format: "r32uint" }]
            },
            primitive: { topology: "triangle-list", cullMode: "none" },
            depthStencil: {
              format: "depth32float",
              depthWriteEnabled: true,
              depthCompare: "greater"
            }
          }),
        "OctahedralImpostorPass/visPipe",
        PipelineCompilationPriority.Material
      )
      .then((p) => {
        if (!this.destroyed) this.visPipeline = p;
      });
    void this.visReady.catch(() => undefined);
  }

  private getOrCreateShadeVariant(
    vsmFilter: VsmFilterMode | null,
    temporal: boolean,
    physicalSun: boolean,
    hasLights: boolean,
    surfaceWeather: boolean
  ): ShadePipelineVariant {
    const key = `${vsmFilter ?? "none"}/${temporal ? 1 : 0}/${physicalSun ? 1 : 0}/${hasLights ? 1 : 0}/${surfaceWeather ? 1 : 0}`;
    const existing = this.shadeVariants.get(key);
    if (existing) return existing;

    const C = GPUShaderStage.COMPUTE;
    const group0Layout = this.device.createBindGroupLayout({
      label: `OctahedralImpostorPass/shadeG0-${key}`,
      entries: [
        { binding: 0, visibility: C, buffer: { type: "uniform", minBindingSize: IMPOSTOR_VIEW_UNIFORM_BYTES } },
        { binding: 1, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: C, texture: { sampleType: "uint" } },
        { binding: 5, visibility: C, texture: { sampleType: "depth" } }
      ]
    });

    const g1Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 5, visibility: C, texture: { sampleType: "float" } },
      { binding: 6, visibility: C, texture: { sampleType: "float" } },
      { binding: 7, visibility: C, texture: { sampleType: "float" } },
      { binding: 15, visibility: C, sampler: { type: "filtering" } }
    ];
    if (hasLights) {
      g1Entries.push({ binding: 0, visibility: C, buffer: { type: "read-only-storage" } });
    }
    if (vsmFilter !== null) {
      g1Entries.push(
        { binding: 2, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 8, visibility: C, buffer: { type: "uniform" } },
        { binding: 9, visibility: C, buffer: { type: "uniform" } },
        { binding: 10, visibility: C, texture: { sampleType: "depth" } },
        { binding: 16, visibility: C, sampler: { type: "non-filtering" } }
      );
    }
    if (physicalSun) {
      g1Entries.push(
        { binding: 12, visibility: C, buffer: { type: "uniform", minBindingSize: PHYSICAL_ATMOSPHERE_UNIFORM_BYTES } },
        { binding: 14, visibility: C, texture: { sampleType: "float" } },
        { binding: 20, visibility: C, sampler: { type: "filtering" } }
      );
    }
    if (surfaceWeather) {
      g1Entries.push(foliageWeatherLayoutEntry(C));
    }
    const requiredLightingBindings = new Set(g1Entries.map((e) => e.binding));
    const group1Layout = this.device.createBindGroupLayout({
      label: `OctahedralImpostorPass/shadeG1-${key}`,
      entries: g1Entries
    });

    const g2Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: C, texture: { sampleType: "float", viewDimension: "2d-array" } },
      { binding: 1, visibility: C, texture: { sampleType: "float", viewDimension: "2d-array" } },
      { binding: 2, visibility: C, texture: { sampleType: "float", viewDimension: "2d-array" } },
      { binding: 3, visibility: C, sampler: { type: "filtering" } },
      { binding: 4, visibility: C, storageTexture: { access: "write-only", format: "rgba16float" } },
      { binding: 8, visibility: C, texture: { sampleType: "float", viewDimension: "2d-array" } }
    ];
    if (temporal) {
      g2Entries.push(
        { binding: 5, visibility: C, storageTexture: { access: "write-only", format: NATIVE_TEMPORAL_SEED_FORMAT } },
        { binding: 6, visibility: C, storageTexture: { access: "write-only", format: "rgba8unorm" } },
        { binding: 7, visibility: C, storageTexture: { access: "write-only", format: "r32uint" } }
      );
    }
    const group2Layout = this.device.createBindGroupLayout({
      label: `OctahedralImpostorPass/shadeG2-${key}`,
      entries: g2Entries
    });

    const layout = this.device.createPipelineLayout({
      label: `OctahedralImpostorPass/shadeLayout-${key}`,
      bindGroupLayouts: [group0Layout, group1Layout, group2Layout]
    });
    const code = octahedralImpostorShadeWgsl({ vsmFilter, temporal, physicalSun, hasLights, surfaceWeather });
    const mod = this.device.createShaderModule({
      label: `OctahedralImpostorPass/shadeShader-${key}`,
      code
    });
    const variant: ShadePipelineVariant = {
      group0Layout,
      group1Layout,
      group2Layout,
      requiredLightingBindings
    };
    this.shadeVariants.set(key, variant);
    variant.ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        () =>
          this.device.createComputePipelineAsync({
            label: `OctahedralImpostorPass/shadePipe-${key}`,
            layout,
            compute: { module: mod, entryPoint: "cs_impostor_shade" }
          }),
        `OctahedralImpostorPass/shadePipe-${key}`,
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

  private ensureVsmShadowResources(): void {
    if (this.shadowQueued) {
      return;
    }
    this.shadowQueued = true;
    this.shadowCfgUbo = this.device.createBuffer({
      label: "OctahedralImpostorPass/vsmShadowCfg",
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const pairsBytes = MAX_IMPOSTOR_SHADOW_PAIRS * 8;
    this.shadowPairsBuf = this.device.createBuffer({
      label: "OctahedralImpostorPass/vsmShadowPairs",
      size: pairsBytes,
      usage: GPUBufferUsage.STORAGE
    });
    this.shadowIndirectBuf = this.device.createBuffer({
      label: "OctahedralImpostorPass/vsmShadowIndirect",
      size: 20,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    });
    for (const [buf, bytes] of [
      [this.shadowCfgUbo, 32],
      [this.shadowPairsBuf, pairsBytes],
      [this.shadowIndirectBuf, 20]
    ] as const) {
      const h = this.accounting?.created(
        {
          kind: "buffer",
          category: "resident",
          owner: "OctahedralImpostorPass",
          bytes,
          label: buf.label
        },
        buf
      );
      if (h) {
        this.handles.push(h);
      }
    }

    const C = GPUShaderStage.COMPUTE;
    this.shadowCullLayout = this.device.createBindGroupLayout({
      label: "OctahedralImpostorPass/vsmShadowCullBgl",
      entries: [
        { binding: 0, visibility: C, buffer: { type: "uniform" } },
        { binding: 1, visibility: C, buffer: { type: "uniform", minBindingSize: 32 } },
        { binding: 2, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 6, visibility: C, buffer: { type: "storage" } },
        { binding: 7, visibility: C, buffer: { type: "storage" } },
        { binding: 8, visibility: C, buffer: { type: "read-only-storage" } }
      ]
    });
    const cullPipeLayout = this.device.createPipelineLayout({
      label: "OctahedralImpostorPass/vsmShadowCullLayout",
      bindGroupLayouts: [this.shadowCullLayout]
    });
    const cullMod = this.device.createShaderModule({
      label: "OctahedralImpostorPass/vsmShadowCullShader",
      code: IMPOSTOR_VSM_SHADOW_CULL_WGSL
    });
    const shadowQueue = PipelineCompilationQueue.forDevice(this.device);
    const cullJob = shadowQueue
      .run(
        () =>
          this.device.createComputePipelineAsync({
            label: "OctahedralImpostorPass/vsmShadowCullPipe",
            layout: cullPipeLayout,
            compute: { module: cullMod, entryPoint: "cull_shadow_pairs" }
          }),
        "OctahedralImpostorPass/vsmShadowCullPipe",
        PipelineCompilationPriority.Material
      )
      .then((p) => {
        if (!this.destroyed) this.shadowCullPipe = p;
      });
    const clampJob = shadowQueue
      .run(
        () =>
          this.device.createComputePipelineAsync({
            label: "OctahedralImpostorPass/vsmShadowClampPipe",
            layout: cullPipeLayout,
            compute: { module: cullMod, entryPoint: "clamp_shadow_args" }
          }),
        "OctahedralImpostorPass/vsmShadowClampPipe",
        PipelineCompilationPriority.Material
      )
      .then((p) => {
        if (!this.destroyed) this.shadowClampPipe = p;
      });

    const V = GPUShaderStage.VERTEX;
    const F = GPUShaderStage.FRAGMENT;
    const VF = V | F;
    this.shadowRasterG0Layout = this.device.createBindGroupLayout({
      label: "OctahedralImpostorPass/vsmShadowRasterG0",
      entries: [
        { binding: 0, visibility: VF, buffer: { type: "uniform" } },
        { binding: 1, visibility: V, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: V, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: V, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: V, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: V, buffer: { type: "read-only-storage" } }
      ]
    });
    this.shadowRasterG1Layout = this.device.createBindGroupLayout({
      label: "OctahedralImpostorPass/vsmShadowRasterG1",
      entries: [
        { binding: 0, visibility: F, texture: { sampleType: "float", viewDimension: "2d-array" } },
        { binding: 1, visibility: F, texture: { sampleType: "float", viewDimension: "2d-array" } },
        { binding: 2, visibility: F, sampler: { type: "filtering" } }
      ]
    });
    const rasterPipeLayout = this.device.createPipelineLayout({
      label: "OctahedralImpostorPass/vsmShadowRasterLayout",
      bindGroupLayouts: [this.shadowRasterG0Layout, this.shadowRasterG1Layout]
    });
    const rasterMod = this.device.createShaderModule({
      label: "OctahedralImpostorPass/vsmShadowRasterShader",
      code: IMPOSTOR_VSM_SHADOW_RASTER_WGSL
    });
    const rasterJob = shadowQueue
      .run(
        () =>
          this.device.createRenderPipelineAsync({
            label: "OctahedralImpostorPass/vsmShadowRasterPipe",
            layout: rasterPipeLayout,
            vertex: { module: rasterMod, entryPoint: "vs_impostor_vsm" },
            fragment: { module: rasterMod, entryPoint: "fs_impostor_vsm", targets: [] },
            primitive: { topology: "triangle-list", cullMode: "none" },
            depthStencil: {
              format: "depth32float",
              depthWriteEnabled: true,
              depthCompare: "greater"
            }
          }),
        "OctahedralImpostorPass/vsmShadowRasterPipe",
        PipelineCompilationPriority.Material
      )
      .then((p) => {
        if (!this.destroyed) this.shadowRasterPipe = p;
      });
    this.shadowReady = Promise.all([cullJob, clampJob, rasterJob]).then(() => undefined);
    void this.shadowReady.catch(() => undefined);
  }
}

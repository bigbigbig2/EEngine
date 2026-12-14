/**
 * Card I/M6 Solid Glass Dual-Interface Refraction & Volume Transport Pass (`Transparency/SolidGlassRefract`, Scope 386).
 *
 * Strictly on-demand: `0 Pass / 0 B` when no refractive transmission (`transmission_factor > 0`) exists in the scene.
 * When active, compiles async via `PipelineCompilationQueue`, reuses the shared `Merged-CWBVH-8` inline shadow
 * bind group for exact arbitrary-triangle-mesh dual-interface exit + TIR bounces, evaluates Beer-Lambert absorption
 * and dielectric Fresnel, and applies off-axis `(T_RH, S_RH)` media transport when `FogView` is active.
 */
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import {
  packSolidGlassParams,
  SOLID_GLASS_PARAMS_BYTES,
  solidGlassRefractionWgsl
} from "../../shaders/lighting/solid_glass_refraction.js";
import { SHARED_SHADOW_VOLUME_PARAMS_BYTES } from "../../shaders/lighting/shared_shadow_volume.js";
import { GI_CWBVH8_SHADOW_OPTICS_BYTES } from "../../shaders/gi/gi_cwbvh8.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";

const COMPUTE = 4;

interface PipelineEntry {
  readonly layouts: readonly GPUBindGroupLayout[];
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
}

export interface SolidGlassFogInputs {
  readonly parameters: GPUBuffer;
  readonly environment: GPUBuffer;
  readonly scatter3d: GPUTextureView;
  readonly transmittanceLut: GPUTextureView;
  readonly skyIrradianceLut: GPUTextureView;
}

export interface SolidGlassSharedShadowInputs {
  readonly view: GPUTextureView;
  readonly params: GPUBuffer;
}

export interface SolidGlassRefractionEncodeInput {
  readonly command: GPUCommandContext;
  readonly width: number;
  readonly height: number;
  readonly inverseViewProjection: Float32Array;
  readonly viewProjection: Float32Array;
  readonly cameraPosition: readonly [number, number, number];
  readonly preExposure: number;
  readonly sunDirection: readonly [number, number, number];
  readonly sunActive: boolean;
  readonly sunIrradiance: readonly [number, number, number];
  readonly skyScale: number;
  readonly glassGbuf: GPUTexture;
  readonly glassDepth: GPUTexture;
  readonly opaqueHdr: GPUTexture;
  readonly opaqueDepth: GPUTexture;
  readonly outputHdr: GPUTexture;
  readonly skySpecIbl?: GPUTextureView | null;
  readonly sharedShadow?: SolidGlassSharedShadowInputs | null;
  readonly shadowQuery?: GiSceneQuery | null;
  readonly shadowOpticsBuffer?: GPUBuffer | null;
  readonly fog?: SolidGlassFogInputs | null;
  /** Capture-only transmission delta buffer (`width * height * 8 B`); null/undefined in production. */
  readonly transmissionTermsBuffer?: GPUBuffer | null;
}

export class SolidGlassRefractionPass {
  private readonly pipelines = new Map<string, PipelineEntry>();
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly tracked = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly paramsData = new ArrayBuffer(SOLID_GLASS_PARAMS_BYTES);

  private linearSamplerObj: GPUSampler | null = null;
  private paramsBuf: GPUBuffer | null = null;
  private neutralSkyTex: GPUTexture | null = null;
  private neutralSkyView: GPUTextureView | null = null;
  private neutralShvTex: GPUTexture | null = null;
  private neutralShvView: GPUTextureView | null = null;
  private neutralShvParams: GPUBuffer | null = null;
  private neutralOpticsBuf: GPUBuffer | null = null;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get allocatedBytes(): number {
    if (this.paramsBuf === null) {
      return 0;
    }
    return (
      SOLID_GLASS_PARAMS_BYTES +
      8 +
      8 +
      SHARED_SHADOW_VOLUME_PARAMS_BYTES +
      GI_CWBVH8_SHADOW_OPTICS_BYTES
    );
  }

  private track(res: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number, label: string): void {
    if (this.accounting !== undefined) {
      this.tracked.set(
        res,
        this.accounting.created({
          kind,
          owner: "SolidGlassRefractionPass",
          category: "transient",
          bytes,
          label
        })
      );
    }
  }

  private releaseTracked(res: GPUBuffer | GPUTexture | null, immediate = false): void {
    if (res === null) {
      return;
    }
    const handle = this.tracked.get(res);
    this.tracked.delete(res);
    if (immediate) {
      res.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
      return;
    }
    if (handle !== undefined) {
      this.accounting?.setState(handle, "retiring");
    }
    const finalize = (): void => {
      res.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
    };
    const done = this.device.queue?.onSubmittedWorkDone?.();
    if (done !== undefined) {
      void done.then(finalize, finalize);
    } else {
      finalize();
    }
  }

  /** Strictly releases all GPU buffers/fallbacks (`0 B`) when no refractive glass exists. */
  releaseResources(immediate = false): void {
    if (
      this.paramsBuf === null &&
      this.neutralSkyTex === null &&
      this.neutralShvTex === null &&
      this.neutralShvParams === null &&
      this.neutralOpticsBuf === null
    ) {
      return;
    }
    this.releaseTracked(this.paramsBuf, immediate);
    this.releaseTracked(this.neutralSkyTex, immediate);
    this.releaseTracked(this.neutralShvTex, immediate);
    this.releaseTracked(this.neutralShvParams, immediate);
    this.releaseTracked(this.neutralOpticsBuf, immediate);
    this.paramsBuf = null;
    this.neutralSkyTex = null;
    this.neutralSkyView = null;
    this.neutralShvTex = null;
    this.neutralShvView = null;
    this.neutralShvParams = null;
    this.neutralOpticsBuf = null;
    this.bindGroups.clear();
  }

  private ensureResources(): {
    readonly paramsBuf: GPUBuffer;
    readonly linearSampler: GPUSampler;
    readonly neutralSkyView: GPUTextureView;
    readonly neutralShvView: GPUTextureView;
    readonly neutralShvParams: GPUBuffer;
    readonly neutralOpticsBuf: GPUBuffer;
  } {
    if (this.linearSamplerObj === null) {
      this.linearSamplerObj = this.device.createSampler({
        label: "SolidGlassRefraction/linear clamp",
        minFilter: "linear",
        magFilter: "linear",
        mipmapFilter: "linear",
        addressModeU: "clamp-to-edge",
        addressModeV: "clamp-to-edge",
        addressModeW: "clamp-to-edge"
      });
    }
    if (this.paramsBuf === null) {
      this.paramsBuf = this.device.createBuffer({
        label: "SolidGlassRefraction/params",
        size: SOLID_GLASS_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.track(this.paramsBuf, "buffer", SOLID_GLASS_PARAMS_BYTES, this.paramsBuf.label);

      this.neutralSkyTex = this.device.createTexture({
        label: "SolidGlassRefraction/neutral sky 1x1",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      this.track(this.neutralSkyTex, "texture", 8, this.neutralSkyTex.label);
      this.neutralSkyView = this.neutralSkyTex.createView();

      this.neutralShvTex = this.device.createTexture({
        label: "SolidGlassRefraction/neutral shv 1x1x1",
        size: [1, 1, 1],
        dimension: "3d",
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      this.track(this.neutralShvTex, "texture", 8, this.neutralShvTex.label);
      this.neutralShvView = this.neutralShvTex.createView({ dimension: "3d" });

      this.neutralShvParams = this.device.createBuffer({
        label: "SolidGlassRefraction/neutral shv params",
        size: SHARED_SHADOW_VOLUME_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM
      });
      this.track(
        this.neutralShvParams,
        "buffer",
        SHARED_SHADOW_VOLUME_PARAMS_BYTES,
        this.neutralShvParams.label
      );

      this.neutralOpticsBuf = this.device.createBuffer({
        label: "SolidGlassRefraction/neutral optics",
        size: GI_CWBVH8_SHADOW_OPTICS_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      const defaultWords = new Uint32Array(12);
      const defaultF32 = new Float32Array(defaultWords.buffer);
      defaultF32[3] = 1.5;
      defaultF32[4] = 0.02;
      defaultWords[5] = 0xffffffff;
      defaultF32[7] = 1.0;
      defaultWords[8] = 0xffcccccc;
      this.device.queue.writeBuffer(this.neutralOpticsBuf, 0, defaultWords);
      this.track(
        this.neutralOpticsBuf,
        "buffer",
        GI_CWBVH8_SHADOW_OPTICS_BYTES,
        this.neutralOpticsBuf.label
      );
      this.bindGroups.clear();
    }
    return {
      paramsBuf: this.paramsBuf,
      linearSampler: this.linearSamplerObj,
      neutralSkyView: this.neutralSkyView!,
      neutralShvView: this.neutralShvView!,
      neutralShvParams: this.neutralShvParams!,
      neutralOpticsBuf: this.neutralOpticsBuf!
    };
  }

  private pipelineKey(withCwbvh: boolean, withFog: boolean, lightingTerms: boolean): string {
    return `${Number(withCwbvh)}/${Number(withFog)}/${Number(lightingTerms)}`;
  }

  prepare(
    options: { readonly withCwbvh: boolean; readonly withFog: boolean; readonly lightingTerms?: boolean },
    priority = PipelineCompilationPriority.Normal
  ): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }
    const lightingTerms = options.lightingTerms === true;
    const key = this.pipelineKey(options.withCwbvh, options.withFog, lightingTerms);
    const existing = this.pipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const g0Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" } },
      { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 3, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
      { binding: 4, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 5, visibility: COMPUTE, texture: { sampleType: "float" } },
      { binding: 6, visibility: COMPUTE, sampler: { type: "filtering" } },
      { binding: 7, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
      { binding: 8, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 9, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      ...(lightingTerms
        ? [{ binding: 10, visibility: COMPUTE, buffer: { type: "storage" as const } }]
        : [])
    ];
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const g1Entries: GPUBindGroupLayoutEntry[] = options.withCwbvh
      ? [
          read(0),
          read(1),
          read(2),
          read(3),
          read(4),
          read(5),
          read(6),
          read(7),
          read(8),
          { binding: 9, visibility: COMPUTE, buffer: { type: "uniform" } },
          read(10)
        ]
      : [read(8)];
    const layouts: GPUBindGroupLayout[] = [
      this.device.createBindGroupLayout({ label: `SolidGlassRefraction/g0/${key}`, entries: g0Entries }),
      this.device.createBindGroupLayout({ label: `SolidGlassRefraction/g1/${key}`, entries: g1Entries })
    ];
    if (options.withFog) {
      layouts.push(
        this.device.createBindGroupLayout({
          label: `SolidGlassRefraction/g2-fog/${key}`,
          entries: [
            { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: COMPUTE, buffer: { type: "uniform" } },
            { binding: 2, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
            { binding: 3, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
            { binding: 4, visibility: COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } }
          ]
        })
      );
    }

    const source = solidGlassRefractionWgsl(options.withCwbvh, options.withFog, lightingTerms);
    const entry: PipelineEntry = { layouts, ready: Promise.resolve() };
    const ready = PipelineCompilationQueue.forDevice(this.device)
      .run(
        async () => {
          const module = this.device.createShaderModule({
            label: `SolidGlassRefraction/${key}`,
            code: source
          });
          const layout = this.device.createPipelineLayout({ bindGroupLayouts: [...layouts] });
          return await this.device.createComputePipelineAsync({
            label: `SolidGlassRefraction/${key}`,
            layout,
            compute: { module, entryPoint: "main" }
          });
        },
        `SolidGlassRefraction/${key}`,
        priority
      )
      .then((pipeline) => {
        entry.pipeline = pipeline;
      })
      .catch((error) => {
        if (this.pipelines.get(key) === entry) {
          this.pipelines.delete(key);
        }
        throw error;
      });
    Object.assign(entry, { ready });
    this.pipelines.set(key, entry);
    return ready;
  }

  encode(input: SolidGlassRefractionEncodeInput): boolean {
    if (this.destroyed) {
      return false;
    }
    const maxStorage = this.device.limits.maxStorageBuffersPerShaderStage;
    const lightingTerms = input.transmissionTermsBuffer != null;
    const minCwbvhStorage = lightingTerms ? 11 : 10;
    const withCwbvh =
      input.shadowQuery != null &&
      input.shadowQuery.shadowInlineReady &&
      maxStorage >= minCwbvhStorage;
    const withFog = input.fog != null;
    const key = this.pipelineKey(withCwbvh, withFog, lightingTerms);
    const entry = this.pipelines.get(key);
    if (entry === undefined || entry.pipeline === undefined) {
      void this.prepare(
        { withCwbvh, withFog, lightingTerms },
        PipelineCompilationPriority.Material
      ).catch(() => undefined);
      return false;
    }

    const res = this.ensureResources();
    const packed = packSolidGlassParams(
      {
        inverseViewProjection: input.inverseViewProjection,
        viewProjection: input.viewProjection,
        cameraPosition: input.cameraPosition,
        preExposure: input.preExposure,
        sunDirection: input.sunDirection,
        sunActive: input.sunActive,
        sunIrradiance: input.sunIrradiance,
        hasCwbvh: withCwbvh,
        width: input.width,
        height: input.height,
        hasFog: withFog,
        hasSharedShadow: input.sharedShadow != null,
        skyScale: input.skyScale
      },
      this.paramsData
    );
    this.device.queue.writeBuffer(res.paramsBuf, 0, packed);

    const g0Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: res.paramsBuf } },
      { binding: 1, resource: input.glassGbuf.createView() },
      { binding: 2, resource: input.glassDepth.createView({ aspect: "depth-only" }) },
      { binding: 3, resource: input.opaqueHdr.createView() },
      { binding: 4, resource: input.opaqueDepth.createView({ aspect: "depth-only" }) },
      { binding: 5, resource: input.skySpecIbl ?? res.neutralSkyView },
      { binding: 6, resource: res.linearSampler },
      { binding: 7, resource: input.sharedShadow?.view ?? res.neutralShvView },
      { binding: 8, resource: { buffer: input.sharedShadow?.params ?? res.neutralShvParams } },
      { binding: 9, resource: input.outputHdr.createView() },
      ...(lightingTerms && input.transmissionTermsBuffer != null
        ? [{ binding: 10, resource: { buffer: input.transmissionTermsBuffer } }]
        : [])
    ];
    const g0 = this.bindGroups.create(this.device, {
      layout: entry.layouts[0]!,
      entries: g0Entries
    });

    let g1: GPUBindGroup | null = null;
    if (withCwbvh) {
      g1 = input.shadowQuery!.encodeInlineShadowGroup(input.command, entry.layouts[1]!);
      if (g1 === null) {
        return false;
      }
    } else {
      g1 = this.bindGroups.create(this.device, {
        layout: entry.layouts[1]!,
        entries: [{ binding: 8, resource: { buffer: input.shadowOpticsBuffer ?? res.neutralOpticsBuf } }]
      });
    }

    let g2: GPUBindGroup | null = null;
    if (withFog && input.fog != null) {
      g2 = this.bindGroups.create(this.device, {
        layout: entry.layouts[2]!,
        entries: [
          { binding: 0, resource: { buffer: input.fog.parameters } },
          { binding: 1, resource: { buffer: input.fog.environment } },
          { binding: 2, resource: input.fog.scatter3d },
          { binding: 3, resource: input.fog.transmittanceLut },
          { binding: 4, resource: input.fog.skyIrradianceLut }
        ]
      });
    }

    const pass = beginNativeComputePass(input.command.gpu_encoder, 386, {
      label: "Transparency/SolidGlassRefract"
    });
    pass.setPipeline(entry.pipeline);
    pass.setBindGroup(0, g0);
    pass.setBindGroup(1, g1);
    if (g2 !== null) {
      pass.setBindGroup(2, g2);
    }
    pass.dispatchWorkgroups(Math.ceil(input.width / 8), Math.ceil(input.height / 8));
    pass.end();
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.releaseResources(true);
    this.pipelines.clear();
    this.bindGroups.clear();
    this.linearSamplerObj = null;
  }
}

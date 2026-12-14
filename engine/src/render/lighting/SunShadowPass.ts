import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { NATIVE_TEMPORAL_SEED_VIEW_BYTES } from "../../gpu/FinalPixelAbi.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import {
  estimateTextureBytes,
  type ResourceAccounting,
  type ResourceHandle
} from "../../gpu/ResourceAccounting.js";
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";
import {
  SUN_SHADOW_DILATE_AND_PYR0_WGSL,
  SUN_SHADOW_PYR_DOWN_WGSL,
  SUN_SHADOW_V2_PARAMS_BYTES,
  packSunShadowV2Params,
  sunShadowClassifyAndPreMarchWgsl,
  sunShadowCwbvh8ActiveTilesWgsl,
  sunShadowSigmaResolveWgsl,
  sunShadowTemporalAccumWgsl,
  type SunShadowClassifyMode
} from "../../shaders/lighting/sun_shadow_v2.js";

const SCOPE_SUN_SHADOW_CLASSIFY = 362;
const SCOPE_SUN_SHADOW_CWBVH8 = 378;
const SCOPE_SUN_SHADOW_SIGMA = 379;
const COMPUTE = 4; // GPUShaderStage.COMPUTE (safe under Node/SSR import)

/**
 * Contact shadow configuration on `Scene.contactShadows` (Card H2: consumed natively by
 * `SunShadowPass` 0–25 cm `groundCoverDepth` pre-march; retired `BendScreenSpaceShadowsPass`).
 */
export interface ContactShadowSettings {
  /**
   * "auto" (default): activates 0-25 cm full-res contact pre-march automatically whenever
   * sun shadows or ground cover are active; `false` disables contact pre-march (0 extra steps).
   */
  enabled: "auto" | boolean;
  /** World-space thickness guard (m) for 0-25 cm linear screen-depth pre-march (default 0.035 m). */
  surfaceThickness: number;
  /** Legacy compatibility field retained for scene presets. */
  bilinearThreshold: number;
  /** Legacy compatibility field retained for scene presets. */
  shadowContrast: number;
  /** Legacy compatibility field retained for scene presets. */
  ignoreEdgePixels: boolean;
  /** Legacy compatibility field retained for scene presets. */
  useEarlyOut: boolean;
  /** Legacy compatibility field retained for scene presets (local shadows use Local VSM / MegaLights). */
  maxLocalLights: number;
  /** Legacy compatibility field retained for scene presets. */
  localMaxDistance: number;
  /** Legacy compatibility field retained for scene presets. */
  debugMode: 0 | 1 | 2 | 3;
}

export function createDefaultContactShadowSettings(): ContactShadowSettings {
  return {
    enabled: "auto",
    surfaceThickness: 0.035,
    bilinearThreshold: 0.06,
    shadowContrast: 4.0,
    ignoreEdgePixels: false,
    useEarlyOut: true,
    maxLocalLights: 0,
    localMaxDistance: 18,
    debugMode: 0
  };
}

export interface SunShadowEncodeInputs {
  readonly width: number;
  readonly height: number;
  readonly settings: GPUBuffer;
  readonly lightingEntries: readonly GPUBindGroupEntry[];
  /** Explicitly binds `groundCoverDepth ?? result.frame.depth` so 215k grass blades receive shadows. */
  readonly contactDepthTexture: GPUTexture;
  readonly previousDepthTexture?: GPUTexture | null;
  readonly deferredRt2View?: GPUTextureView | null;
  readonly outputTexture: GPUTexture;
  readonly vsmActive: boolean;
  readonly vsmFilter: VsmFilterMode;
  readonly vsmDebugActive: boolean;
  readonly vsmCullAux?: GPUBuffer | null;
  readonly sunDirectionToLight: readonly [number, number, number];
  /** Physical solar half-angle tangent (`lightSize * 0.00465`; 0.533 deg => 0.00465). */
  readonly tanSunAngularRadius: number;
  /** World meters per pixel at z = 1 m (`2 * tan(fovY / 2) / height`). */
  readonly pxSizePerMeter: number;
  readonly frameIndex: number;
  readonly temporalSeedView?: GPUBuffer | null;
  readonly temporalReset?: boolean;
  /** Current frame raster pixel jitter `[jx, jy]` so SunShadow cancels Halton drift on static reprojection. */
  readonly temporalJitter?: readonly [number, number] | null;
  readonly contactEnabled: boolean;
  readonly contactThicknessM?: number;
  readonly wpoActive: boolean;
  readonly wpoDisableDistanceM: number;
  readonly shadowQuery?: GiSceneQuery | null;
}

interface PipelineEntry {
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
  layouts?: readonly GPUBindGroupLayout[];
}

const TILE_INDIRECT_RESET = new Uint32Array([0, 1, 1, 0]);
const STAGE1_VSM_SMRT_BINDINGS = new Set([2, 4, 8, 9, 10, 12]);
const STAGE1_VSM_FILTER_BINDINGS = new Set([2, 4, 8, 9, 10, 12, 16]);
const STAGE1_NOVSM_BINDINGS = new Set([4, 12]);

/**
 * Lazy GPU owner for Card H2 Pillar 1 (`V2-H2-Ultra` 3-Stage Hybrid Sun Shadow + Posterior-Variance
 * Elliptical SIGMA-Pyramid). Replaces `BendScreenSpaceShadowsPass` (Scope 334) and legacy 1-pass VSM
 * resolve. Uses storage buffers for history/pyramid stages so all 5 SIGMA dispatches coalesce into
 * ONE single WebGPU compute pass with 0 texture usage-scope conflicts.
 * Strictly releases all GPU buffers/textures (`0 Pass / 0 B`) when sun shadows are off.
 */
export class SunShadowPass {
  private readonly classifyPipelines = new Map<string, PipelineEntry>();
  private readonly cwbvhPipelines = new Map<string, PipelineEntry>();
  private readonly temporalPipelines = new Map<boolean, PipelineEntry>();
  private readonly sigmaPipelines = new Map<string, PipelineEntry>();
  private dilatePyr0Pipeline: PipelineEntry | null = null;
  private pyrDownPipeline: PipelineEntry | null = null;

  private readonly handles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private size: readonly [number, number] = [0, 0];
  private pyrDims: readonly [number, number, number, number, number, number] = [1, 1, 1, 1, 1, 1];
  private paramsBuffer: GPUBuffer | null = null;
  private readonly paramsData = new ArrayBuffer(SUN_SHADOW_V2_PARAMS_BYTES);
  private pyr1DimsBuffer: GPUBuffer | null = null;
  private pyr2DimsBuffer: GPUBuffer | null = null;
  private rawVisDistBuffer: GPUBuffer | null = null;
  private activeTilesBuffer: GPUBuffer | null = null;
  private tileIndirectBuffer: GPUBuffer | null = null;
  private maxActiveTiles = 0;

  private historyA: GPUBuffer | null = null;
  private historyB: GPUBuffer | null = null;
  private dilatedMeta: GPUBuffer | null = null;
  private pyr0: GPUBuffer | null = null;
  private pyr1: GPUBuffer | null = null;
  private pyr2: GPUBuffer | null = null;

  // Lazily allocated ONLY when scene has optically absorbing transparent shadow casters (0 B otherwise).
  private rawTint: GPUBuffer | null = null;
  private tintA: GPUBuffer | null = null;
  private tintB: GPUBuffer | null = null;
  private tintSize: readonly [number, number] = [0, 0];

  private dummyRt2: GPUTexture | null = null;
  private dummyRt2View: GPUTextureView | null = null;
  private dummyCullAux: GPUBuffer | null = null;
  private dummySeedView: GPUBuffer | null = null;

  private historyIndex = 0;
  private historyValid = false;
  private prevJitter: readonly [number, number] = [0, 0];

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  private trackBuffer(buffer: GPUBuffer, label: string): GPUBuffer {
    if (this.accounting !== undefined) {
      this.handles.set(
        buffer,
        this.accounting.created({
          kind: "buffer",
          label,
          owner: "SunShadowPass",
          category: "work-cache",
          bytes: buffer.size
        })
      );
    }
    return buffer;
  }

  private trackTexture(
    texture: GPUTexture,
    width: number,
    height: number,
    format: GPUTextureFormat,
    label: string
  ): GPUTexture {
    if (this.accounting !== undefined) {
      this.handles.set(
        texture,
        this.accounting.created({
          kind: "texture",
          label,
          owner: "SunShadowPass",
          category: "work-cache",
          bytes: estimateTextureBytes({ width, height, format })
        })
      );
    }
    return texture;
  }

  private releaseTracked(resource: GPUBuffer | GPUTexture | null): void {
    if (resource === null) {
      return;
    }
    const handle = this.handles.get(resource);
    if (handle !== undefined) {
      this.accounting?.destroyed(handle);
      this.handles.delete(resource);
    }
    resource.destroy();
  }

  get allocatedBytes(): number {
    let total = 0;
    for (const [res] of this.handles) {
      if ("size" in res) {
        total += res.size;
      } else {
        total += estimateTextureBytes({
          width: res.width,
          height: res.height,
          format: res.format
        });
      }
    }
    return total;
  }

  private makeInlineShadowLayout(): GPUBindGroupLayout {
    const roStorage = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    return this.device.createBindGroupLayout({
      label: "SunShadow/cwbvh8-g1",
      entries: [
        roStorage(0),
        roStorage(1),
        roStorage(2),
        roStorage(3),
        roStorage(4),
        roStorage(5),
        roStorage(6),
        roStorage(7),
        roStorage(8),
        { binding: 9, visibility: COMPUTE, buffer: { type: "uniform" } },
        roStorage(10)
      ]
    });
  }

  private ensureClassifyPipeline(
    vsmFilter: VsmFilterMode,
    vsmActive: boolean,
    mode: SunShadowClassifyMode,
    hasRt2: boolean,
    priority = PipelineCompilationPriority.Normal
  ): PipelineEntry {
    const effectiveFilter = mode === "smrt" ? "smrt" : mode === "point" ? "point" : vsmFilter;
    const key = `${effectiveFilter}/${Number(vsmActive)}/${mode}/${Number(hasRt2)}`;
    let entry = this.classifyPipelines.get(key);
    if (entry !== undefined) {
      return entry;
    }
    const isSmrt = mode === "smrt";
    const g0Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
      ...(hasRt2 ? [{ binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" as const } }] : []),
      { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 3, visibility: COMPUTE, buffer: { type: "uniform" } },
      ...(vsmActive && isSmrt
        ? [{ binding: 4, visibility: COMPUTE, buffer: { type: "read-only-storage" as const } }]
        : []),
      { binding: 5, visibility: COMPUTE, buffer: { type: "storage" } },
      ...(isSmrt
        ? [
            { binding: 6, visibility: COMPUTE, buffer: { type: "storage" as const } },
            { binding: 7, visibility: COMPUTE, buffer: { type: "storage" as const } }
          ]
        : [{ binding: 8, visibility: COMPUTE, storageTexture: { access: "write-only" as const, format: "rgba8unorm" as const } }])
    ];
    const g0Layout = this.device.createBindGroupLayout({
      label: `SunShadow/classify-g0/${key}`,
      entries: g0Entries
    });
    const g1Entries: GPUBindGroupLayoutEntry[] = vsmActive
      ? [
          { binding: 2, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } },
          { binding: 8, visibility: COMPUTE, buffer: { type: "uniform" } },
          { binding: 9, visibility: COMPUTE, buffer: { type: "uniform" } },
          { binding: 10, visibility: COMPUTE, texture: { sampleType: "depth" } },
          { binding: 12, visibility: COMPUTE, buffer: { type: "uniform" } },
          ...(isSmrt ? [] : [{ binding: 16, visibility: COMPUTE, sampler: { type: "non-filtering" as const } }])
        ]
      : [
          { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } },
          { binding: 12, visibility: COMPUTE, buffer: { type: "uniform" } }
        ];
    const g1Layout = this.device.createBindGroupLayout({
      label: `SunShadow/classify-g1/${key}`,
      entries: g1Entries
    });
    const layouts = [g0Layout, g1Layout] as const;
    const queue = PipelineCompilationQueue.forDevice(this.device);
    const mod = this.device.createShaderModule({
      label: `SunShadow/classify/${key}`,
      code: sunShadowClassifyAndPreMarchWgsl(vsmFilter, vsmActive, mode, hasRt2)
    });
    const created: PipelineEntry = {
      layouts,
      ready: queue
        .run(
          () =>
            this.device.createComputePipelineAsync({
              label: `SunShadow/classify/${key}`,
              layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
              compute: { module: mod, entryPoint: "main" }
            }),
          `SunShadow/classify/${key}`,
          priority
        )
        .then((pipeline) => {
          created.pipeline = pipeline;
        })
    };
    this.classifyPipelines.set(key, created);
    return created;
  }

  private ensureCwbvhPipeline(
    transmissive: boolean,
    hasRt2: boolean,
    priority = PipelineCompilationPriority.Normal
  ): PipelineEntry {
    const key = `${Number(transmissive)}/${Number(hasRt2)}`;
    let entry = this.cwbvhPipelines.get(key);
    if (entry !== undefined) {
      return entry;
    }
    const g0Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
      ...(hasRt2 ? [{ binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" as const } }] : []),
      { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 3, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 4, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 5, visibility: COMPUTE, buffer: { type: "storage" } }
    ];
    if (transmissive) {
      g0Entries.push({ binding: 6, visibility: COMPUTE, buffer: { type: "storage" } });
    }
    const layouts = [
      this.device.createBindGroupLayout({
        label: `SunShadow/cwbvh8-g0/${key}`,
        entries: g0Entries
      }),
      this.makeInlineShadowLayout()
    ] as const;
    const queue = PipelineCompilationQueue.forDevice(this.device);
    const mod = this.device.createShaderModule({
      label: `SunShadow/cwbvh8/${key}`,
      code: sunShadowCwbvh8ActiveTilesWgsl(transmissive, hasRt2)
    });
    const created: PipelineEntry = {
      layouts,
      ready: queue
        .run(
          () =>
            this.device.createComputePipelineAsync({
              label: `SunShadow/cwbvh8/${key}`,
              layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
              compute: { module: mod, entryPoint: "main" }
            }),
          `SunShadow/cwbvh8/${key}`,
          priority
        )
        .then((pipeline) => {
          created.pipeline = pipeline;
        })
    };
    this.cwbvhPipelines.set(key, created);
    return created;
  }

  private ensureTemporalPipeline(
    transmissive: boolean,
    priority = PipelineCompilationPriority.Normal
  ): PipelineEntry {
    let entry = this.temporalPipelines.get(transmissive);
    if (entry !== undefined) {
      return entry;
    }
    const entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 3, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 5, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 6, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 7, visibility: COMPUTE, buffer: { type: "storage" } }
    ];
    if (transmissive) {
      entries.push(
        { binding: 8, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 9, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 10, visibility: COMPUTE, buffer: { type: "storage" } }
      );
    }
    const layouts = [
      this.device.createBindGroupLayout({
        label: `SunShadow/temporal-g0/${Number(transmissive)}`,
        entries
      })
    ] as const;
    const queue = PipelineCompilationQueue.forDevice(this.device);
    const mod = this.device.createShaderModule({
      label: `SunShadow/temporal/${Number(transmissive)}`,
      code: sunShadowTemporalAccumWgsl(transmissive)
    });
    const created: PipelineEntry = {
      layouts,
      ready: queue
        .run(
          () =>
            this.device.createComputePipelineAsync({
              label: `SunShadow/temporal/${Number(transmissive)}`,
              layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
              compute: { module: mod, entryPoint: "main" }
            }),
          `SunShadow/temporal/${Number(transmissive)}`,
          priority
        )
        .then((pipeline) => {
          created.pipeline = pipeline;
        })
    };
    this.temporalPipelines.set(transmissive, created);
    return created;
  }

  private ensureDilateAndPyrPipelines(priority = PipelineCompilationPriority.Normal): readonly [PipelineEntry, PipelineEntry] {
    const queue = PipelineCompilationQueue.forDevice(this.device);
    if (this.dilatePyr0Pipeline === null) {
      const layouts = [
        this.device.createBindGroupLayout({
          label: "SunShadow/dilate-pyr0-g0",
          entries: [
            { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: COMPUTE, texture: { sampleType: "depth" } },
            { binding: 2, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 3, visibility: COMPUTE, buffer: { type: "storage" } },
            { binding: 4, visibility: COMPUTE, buffer: { type: "storage" } }
          ]
        })
      ] as const;
      const mod = this.device.createShaderModule({
        label: "SunShadow/dilate-pyr0",
        code: SUN_SHADOW_DILATE_AND_PYR0_WGSL
      });
      const created: PipelineEntry = {
        layouts,
        ready: queue
          .run(
            () =>
              this.device.createComputePipelineAsync({
                label: "SunShadow/dilate-pyr0",
                layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
                compute: { module: mod, entryPoint: "main" }
              }),
            "SunShadow/dilate-pyr0",
            priority
          )
          .then((pipeline) => {
            created.pipeline = pipeline;
          })
      };
      this.dilatePyr0Pipeline = created;
    }
    if (this.pyrDownPipeline === null) {
      const layouts = [
        this.device.createBindGroupLayout({
          label: "SunShadow/pyr-down-g0",
          entries: [
            { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 2, visibility: COMPUTE, buffer: { type: "storage" } }
          ]
        })
      ] as const;
      const mod = this.device.createShaderModule({
        label: "SunShadow/pyr-down",
        code: SUN_SHADOW_PYR_DOWN_WGSL
      });
      const created: PipelineEntry = {
        layouts,
        ready: queue
          .run(
            () =>
              this.device.createComputePipelineAsync({
                label: "SunShadow/pyr-down",
                layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
                compute: { module: mod, entryPoint: "main" }
              }),
            "SunShadow/pyr-down",
            priority
          )
          .then((pipeline) => {
            created.pipeline = pipeline;
          })
      };
      this.pyrDownPipeline = created;
    }
    return [this.dilatePyr0Pipeline, this.pyrDownPipeline];
  }

  private ensureSigmaPipeline(
    transmissive: boolean,
    hasRt2: boolean,
    priority = PipelineCompilationPriority.Normal
  ): PipelineEntry {
    const key = `${Number(transmissive)}/${Number(hasRt2)}`;
    let entry = this.sigmaPipelines.get(key);
    if (entry !== undefined) {
      return entry;
    }
    const entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
      ...(hasRt2 ? [{ binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" as const } }] : []),
      { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 3, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 4, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 5, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 6, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 7, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 8, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      ...(transmissive
        ? [{ binding: 9, visibility: COMPUTE, buffer: { type: "read-only-storage" } } as GPUBindGroupLayoutEntry]
        : []),
      { binding: 10, visibility: COMPUTE, storageTexture: { access: "write-only", format: "rgba8unorm" } }
    ];
    const layouts = [
      this.device.createBindGroupLayout({
        label: `SunShadow/sigma-g0/${key}`,
        entries
      })
    ] as const;
    const queue = PipelineCompilationQueue.forDevice(this.device);
    const mod = this.device.createShaderModule({
      label: `SunShadow/sigma/${key}`,
      code: sunShadowSigmaResolveWgsl(transmissive, hasRt2)
    });
    const created: PipelineEntry = {
      layouts,
      ready: queue
        .run(
          () =>
            this.device.createComputePipelineAsync({
              label: `SunShadow/sigma/${key}`,
              layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
              compute: { module: mod, entryPoint: "main" }
            }),
          `SunShadow/sigma/${key}`,
          priority
        )
        .then((pipeline) => {
          created.pipeline = pipeline;
        })
    };
    this.sigmaPipelines.set(key, created);
    return created;
  }

  async preparePipelines(
    vsmFilter: VsmFilterMode = "stable-pcf",
    vsmActive = true,
    priority = PipelineCompilationPriority.Normal,
    transmissive = false
  ): Promise<void> {
    const mode: SunShadowClassifyMode = vsmActive && vsmFilter === "point" ? "point" : "smrt";
    const [dilate, pyrDown] = this.ensureDilateAndPyrPipelines(priority);
    const jobs: Promise<void>[] = [
      this.ensureClassifyPipeline(vsmFilter, vsmActive, mode, true, priority).ready,
      this.ensureCwbvhPipeline(false, true, priority).ready,
      this.ensureTemporalPipeline(false, priority).ready,
      dilate.ready,
      pyrDown.ready,
      this.ensureSigmaPipeline(false, true, priority).ready
    ];
    if (transmissive) {
      jobs.push(
        this.ensureCwbvhPipeline(true, true, priority).ready,
        this.ensureTemporalPipeline(true, priority).ready,
        this.ensureSigmaPipeline(true, true, priority).ready
      );
    }
    await Promise.all(jobs);
  }

  private ensureResources(width: number, height: number, transmissive: boolean): void {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    if (this.paramsBuffer === null) {
      this.paramsBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "SunShadow/params",
          size: SUN_SHADOW_V2_PARAMS_BYTES,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        }),
        "SunShadow/params"
      );
      this.pyr1DimsBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "SunShadow/pyr1 dims",
          size: 16,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        }),
        "SunShadow/pyr1 dims"
      );
      this.pyr2DimsBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "SunShadow/pyr2 dims",
          size: 16,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        }),
        "SunShadow/pyr2 dims"
      );
      this.tileIndirectBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "SunShadow/tile indirect",
          size: 16,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
        }),
        "SunShadow/tile indirect"
      );
      this.dummyCullAux = this.trackBuffer(
        this.device.createBuffer({
          label: "SunShadow/dummy cull aux",
          size: 64,
          usage: GPUBufferUsage.STORAGE
        }),
        "SunShadow/dummy cull aux"
      );
      this.dummySeedView = this.trackBuffer(
        this.device.createBuffer({
          label: "SunShadow/dummy seed view",
          size: NATIVE_TEMPORAL_SEED_VIEW_BYTES,
          usage: GPUBufferUsage.UNIFORM
        }),
        "SunShadow/dummy seed view"
      );
      this.dummyRt2 = this.trackTexture(
        this.device.createTexture({
          label: "SunShadow/dummy rt2",
          size: [1, 1],
          format: "rg32uint",
          usage: GPUTextureUsage.TEXTURE_BINDING
        }),
        1,
        1,
        "rg32uint",
        "SunShadow/dummy rt2"
      );
      this.dummyRt2View = createNativeTextureView(this.dummyRt2);
    }

    if (this.size[0] !== w || this.size[1] !== h || this.historyA === null) {
      this.releaseSizedResources();
      const pixels = w * h;
      const tilesX = Math.ceil(w / 8);
      const tilesY = Math.ceil(h / 8);
      this.maxActiveTiles = Math.max(1, tilesX * tilesY);
      const pixBytes = Math.max(16, pixels * 4);
      this.rawVisDistBuffer = this.trackBuffer(
        this.device.createBuffer({ label: "SunShadow/raw vis-dist", size: pixBytes, usage: GPUBufferUsage.STORAGE }),
        "SunShadow/raw vis-dist"
      );
      this.activeTilesBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "SunShadow/active tiles",
          size: Math.max(16, this.maxActiveTiles * 4),
          usage: GPUBufferUsage.STORAGE
        }),
        "SunShadow/active tiles"
      );
      this.historyA = this.trackBuffer(
        this.device.createBuffer({ label: "SunShadow/history A", size: pixBytes, usage: GPUBufferUsage.STORAGE }),
        "SunShadow/history A"
      );
      this.historyB = this.trackBuffer(
        this.device.createBuffer({ label: "SunShadow/history B", size: pixBytes, usage: GPUBufferUsage.STORAGE }),
        "SunShadow/history B"
      );
      this.dilatedMeta = this.trackBuffer(
        this.device.createBuffer({ label: "SunShadow/dilated meta", size: pixBytes, usage: GPUBufferUsage.STORAGE }),
        "SunShadow/dilated meta"
      );

      const p0w = Math.max(1, Math.ceil(w / 2));
      const p0h = Math.max(1, Math.ceil(h / 2));
      const p1w = Math.max(1, Math.ceil(p0w / 2));
      const p1h = Math.max(1, Math.ceil(p0h / 2));
      const p2w = Math.max(1, Math.ceil(p1w / 2));
      const p2h = Math.max(1, Math.ceil(p1h / 2));
      this.pyr0 = this.trackBuffer(
        this.device.createBuffer({ label: "SunShadow/SIGMA pyr0", size: Math.max(16, p0w * p0h * 8), usage: GPUBufferUsage.STORAGE }),
        "SunShadow/SIGMA pyr0"
      );
      this.pyr1 = this.trackBuffer(
        this.device.createBuffer({ label: "SunShadow/SIGMA pyr1", size: Math.max(16, p1w * p1h * 8), usage: GPUBufferUsage.STORAGE }),
        "SunShadow/SIGMA pyr1"
      );
      this.pyr2 = this.trackBuffer(
        this.device.createBuffer({ label: "SunShadow/SIGMA pyr2", size: Math.max(16, p2w * p2h * 8), usage: GPUBufferUsage.STORAGE }),
        "SunShadow/SIGMA pyr2"
      );
      this.pyrDims = [p0w, p0h, p1w, p1h, p2w, p2h];
      this.device.queue.writeBuffer(this.pyr1DimsBuffer!, 0, new Uint32Array([p0w, p0h, p1w, p1h]));
      this.device.queue.writeBuffer(this.pyr2DimsBuffer!, 0, new Uint32Array([p1w, p1h, p2w, p2h]));
      this.size = [w, h];
      this.historyValid = false;
    }

    if (transmissive) {
      if (this.tintSize[0] !== w || this.tintSize[1] !== h || this.rawTint === null) {
        this.releaseTintResources();
        const bytes = Math.max(16, w * h * 4);
        this.rawTint = this.trackBuffer(
          this.device.createBuffer({ label: "SunShadow/raw tint", size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }),
          "SunShadow/raw tint"
        );
        this.tintA = this.trackBuffer(
          this.device.createBuffer({ label: "SunShadow/tint A", size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }),
          "SunShadow/tint A"
        );
        this.tintB = this.trackBuffer(
          this.device.createBuffer({ label: "SunShadow/tint B", size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }),
          "SunShadow/tint B"
        );
        this.tintSize = [w, h];
      }
    } else if (this.rawTint !== null) {
      this.releaseTintResources();
    }
  }

  private releaseTintResources(): void {
    this.releaseTracked(this.rawTint);
    this.releaseTracked(this.tintA);
    this.releaseTracked(this.tintB);
    this.rawTint = null;
    this.tintA = null;
    this.tintB = null;
    this.tintSize = [0, 0];
  }

  private releaseSizedResources(): void {
    this.releaseTracked(this.rawVisDistBuffer);
    this.releaseTracked(this.activeTilesBuffer);
    this.releaseTracked(this.historyA);
    this.releaseTracked(this.historyB);
    this.releaseTracked(this.dilatedMeta);
    this.releaseTracked(this.pyr0);
    this.releaseTracked(this.pyr1);
    this.releaseTracked(this.pyr2);
    this.rawVisDistBuffer = null;
    this.activeTilesBuffer = null;
    this.historyA = null;
    this.historyB = null;
    this.dilatedMeta = null;
    this.pyr0 = null;
    this.pyr1 = null;
    this.pyr2 = null;
    this.size = [0, 0];
    this.historyValid = false;
  }

  /** Releases all transient & persistent GPU memory immediately (`0 Pass / 0 B` when sun shadows off). */
  releaseResources(): void {
    this.releaseSizedResources();
    this.releaseTintResources();
    this.releaseTracked(this.paramsBuffer);
    this.releaseTracked(this.pyr1DimsBuffer);
    this.releaseTracked(this.pyr2DimsBuffer);
    this.releaseTracked(this.tileIndirectBuffer);
    this.releaseTracked(this.dummyCullAux);
    this.releaseTracked(this.dummySeedView);
    this.releaseTracked(this.dummyRt2);
    this.paramsBuffer = null;
    this.pyr1DimsBuffer = null;
    this.pyr2DimsBuffer = null;
    this.tileIndirectBuffer = null;
    this.dummyCullAux = null;
    this.dummySeedView = null;
    this.dummyRt2 = null;
    this.dummyRt2View = null;
    this.maxActiveTiles = 0;
  }

  resetHistory(): void {
    this.historyValid = false;
  }

  encode(command: GPUCommandContext, inputs: SunShadowEncodeInputs): boolean {
    const w = Math.max(1, inputs.width);
    const h = Math.max(1, inputs.height);
    const classifyMode: SunShadowClassifyMode = inputs.vsmDebugActive
      ? "debug"
      : inputs.vsmActive && inputs.vsmFilter === "point"
        ? "point"
        : "smrt";
    const bypassSigma = classifyMode !== "smrt";
    const hasRt2 = inputs.deferredRt2View !== undefined && inputs.deferredRt2View !== null;
    const shadowQuery = !bypassSigma && inputs.shadowQuery?.shadowInlineReady ? inputs.shadowQuery : null;
    const transmissive = shadowQuery !== null && shadowQuery.hasTransparentShadowCasters;

    const classifyEntry = this.ensureClassifyPipeline(inputs.vsmFilter, inputs.vsmActive, classifyMode, hasRt2);
    const cwbvhEntry = shadowQuery !== null ? this.ensureCwbvhPipeline(transmissive, hasRt2) : null;
    const temporalEntry = !bypassSigma ? this.ensureTemporalPipeline(transmissive) : null;
    const [dilateEntry, pyrDownEntry] = !bypassSigma ? this.ensureDilateAndPyrPipelines() : [null, null];
    const sigmaEntry = !bypassSigma ? this.ensureSigmaPipeline(transmissive, hasRt2) : null;

    if (
      classifyEntry.pipeline === undefined ||
      (!bypassSigma &&
        (temporalEntry?.pipeline === undefined ||
          dilateEntry?.pipeline === undefined ||
          pyrDownEntry?.pipeline === undefined ||
          sigmaEntry?.pipeline === undefined))
    ) {
      return false;
    }
    const useCwbvh = shadowQuery !== null && cwbvhEntry?.pipeline !== undefined;
    const useTint = transmissive && useCwbvh;

    this.ensureResources(w, h, useTint);

    if (inputs.temporalReset) {
      this.historyValid = false;
    }
    const currJitter: readonly [number, number] = inputs.temporalJitter ?? [0, 0];
    const prevJitter: readonly [number, number] = this.historyValid ? this.prevJitter : currJitter;
    const jitterDeltaPx: readonly [number, number] = [
      currJitter[0] - prevJitter[0],
      currJitter[1] - prevJitter[1]
    ];
    const prevIdx = this.historyIndex;
    const currIdx = 1 - prevIdx;
    const prevHistoryBuf = prevIdx === 0 ? this.historyA! : this.historyB!;
    const currHistoryBuf = currIdx === 0 ? this.historyA! : this.historyB!;
    const prevTintBuf = prevIdx === 0 ? this.tintA : this.tintB;
    const currTintBuf = currIdx === 0 ? this.tintA : this.tintB;

    const hasPrevDepth =
      inputs.previousDepthTexture !== undefined &&
      inputs.previousDepthTexture !== null &&
      inputs.previousDepthTexture !== inputs.contactDepthTexture;

    packSunShadowV2Params(
      {
        sunDirectionToLight: inputs.sunDirectionToLight,
        tanSunAngularRadius: inputs.tanSunAngularRadius,
        width: w,
        height: h,
        pxSizePerMeter: inputs.pxSizePerMeter,
        frameIndex: inputs.frameIndex,
        maxActiveTiles: this.maxActiveTiles,
        cwbvhActive: useCwbvh,
        wpoActive: inputs.wpoActive,
        wpoDisableDistanceM: inputs.wpoDisableDistanceM,
        contactEnabled: inputs.contactEnabled,
        contactThicknessM: inputs.contactThicknessM,
        hasTransparent: useTint,
        bypassSigma,
        hasRt2: inputs.deferredRt2View !== undefined && inputs.deferredRt2View !== null,
        temporalValid: this.historyValid && inputs.temporalSeedView !== undefined && inputs.temporalSeedView !== null,
        vsmActive: inputs.vsmActive,
        hasCullAux: inputs.vsmCullAux !== undefined && inputs.vsmCullAux !== null,
        hasPrevDepth,
        jitterDeltaPx
      },
      this.paramsData
    );

    // Upload params & reset indirect tile counter BEFORE opening compute passes (WebGPU rule).
    command.writeBuffer(this.paramsBuffer!, 0, this.paramsData, 0, SUN_SHADOW_V2_PARAMS_BYTES);
    command.writeBuffer(this.tileIndirectBuffer!, 0, TILE_INDIRECT_RESET.buffer, 0, 16);
    if (useTint && this.rawTint !== null) {
      // Clear rawTint to 0 (decoded as vec3f(1.0) white transmittance for skipped tiles).
      command.clearBuffer(this.rawTint);
    }

    const contactDepthView = createNativeTextureView(inputs.contactDepthTexture);
    const outView = createNativeTextureView(inputs.outputTexture);
    const rt2View = inputs.deferredRt2View ?? this.dummyRt2View!;

    const stage1Wanted = !inputs.vsmActive
      ? STAGE1_NOVSM_BINDINGS
      : classifyMode === "smrt"
        ? STAGE1_VSM_SMRT_BINDINGS
        : STAGE1_VSM_FILTER_BINDINGS;
    const g1Entries = inputs.lightingEntries.filter((e) => stage1Wanted.has(e.binding));

    const classifyG0Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: inputs.settings } },
      ...(hasRt2 ? [{ binding: 1, resource: rt2View }] : []),
      { binding: 2, resource: contactDepthView },
      { binding: 3, resource: { buffer: this.paramsBuffer! } },
      ...(inputs.vsmActive && classifyMode === "smrt"
        ? [{ binding: 4, resource: { buffer: inputs.vsmCullAux ?? this.dummyCullAux! } }]
        : []),
      { binding: 5, resource: { buffer: this.rawVisDistBuffer! } },
      ...(classifyMode === "smrt"
        ? [
            { binding: 6, resource: { buffer: this.activeTilesBuffer! } },
            { binding: 7, resource: { buffer: this.tileIndirectBuffer! } }
          ]
        : [{ binding: 8, resource: outView }])
    ];
    const classifyG0 = this.device.createBindGroup({
      label: "SunShadow/classify-g0",
      layout: classifyEntry.layouts![0]!,
      entries: classifyG0Entries
    });
    const classifyG1 = this.device.createBindGroup({
      label: "SunShadow/classify-g1",
      layout: classifyEntry.layouts![1]!,
      entries: g1Entries
    });

    const cwbvhG1 =
      useCwbvh && shadowQuery !== null
        ? shadowQuery.encodeInlineShadowGroup(command, cwbvhEntry!.layouts![1]!)
        : null;

    // Stage 1: Classify + 0-25 cm groundCoverDepth Pre-March + VSM 2.0 SMRT.
    const pass1 = beginNativeComputePass(command, SCOPE_SUN_SHADOW_CLASSIFY, {
      label: "SunShadow/classify & pre-march"
    });
    pass1.setPipeline(classifyEntry.pipeline);
    pass1.setBindGroup(0, classifyG0);
    pass1.setBindGroup(1, classifyG1);
    pass1.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
    pass1.end();

    if (bypassSigma) {
      this.historyValid = false;
      return true;
    }

    // Stage 2: Indirect Merged-CWBVH-8 active 8x4 tile sun trace.
    if (useCwbvh && cwbvhG1 !== null) {
      const cwbvhG0Entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: inputs.settings } },
        ...(hasRt2 ? [{ binding: 1, resource: rt2View }] : []),
        { binding: 2, resource: contactDepthView },
        { binding: 3, resource: { buffer: this.paramsBuffer! } },
        { binding: 4, resource: { buffer: this.activeTilesBuffer! } },
        { binding: 5, resource: { buffer: this.rawVisDistBuffer! } }
      ];
      if (useTint) {
        cwbvhG0Entries.push({ binding: 6, resource: { buffer: this.rawTint! } });
      }
      const cwbvhG0 = this.device.createBindGroup({
        label: "SunShadow/cwbvh8-g0",
        layout: cwbvhEntry!.layouts![0]!,
        entries: cwbvhG0Entries
      });
      const pass2 = beginNativeComputePass(command, SCOPE_SUN_SHADOW_CWBVH8, {
        label: "SunShadow/CWBVH-8 active tiles"
      });
      pass2.setPipeline(cwbvhEntry!.pipeline!);
      pass2.setBindGroup(0, cwbvhG0);
      pass2.setBindGroup(1, cwbvhG1);
      pass2.dispatchWorkgroupsIndirect(this.tileIndirectBuffer!, 0);
      pass2.end();
    }

    // Stages 3A + 3B + 3C + 4 coalesced into ONE single compute pass (all intermediates are storage buffers).
    const prevDepthView = hasPrevDepth
      ? createNativeTextureView(inputs.previousDepthTexture!)
      : contactDepthView;

    const temporalEntries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: inputs.settings } },
      { binding: 1, resource: contactDepthView },
      { binding: 2, resource: prevDepthView },
      { binding: 3, resource: { buffer: this.paramsBuffer! } },
      { binding: 4, resource: { buffer: inputs.temporalSeedView ?? this.dummySeedView! } },
      { binding: 5, resource: { buffer: this.rawVisDistBuffer! } },
      { binding: 6, resource: { buffer: prevHistoryBuf } },
      { binding: 7, resource: { buffer: currHistoryBuf } }
    ];
    if (useTint) {
      temporalEntries.push(
        { binding: 8, resource: { buffer: this.rawTint! } },
        { binding: 9, resource: { buffer: prevTintBuf! } },
        { binding: 10, resource: { buffer: currTintBuf! } }
      );
    }
    const temporalBg = this.device.createBindGroup({
      label: "SunShadow/temporal-g0",
      layout: temporalEntry!.layouts![0]!,
      entries: temporalEntries
    });

    const dilateBg = this.device.createBindGroup({
      label: "SunShadow/dilate-pyr0-g0",
      layout: dilateEntry!.layouts![0]!,
      entries: [
        { binding: 0, resource: { buffer: inputs.settings } },
        { binding: 1, resource: contactDepthView },
        { binding: 2, resource: { buffer: currHistoryBuf } },
        { binding: 3, resource: { buffer: this.dilatedMeta! } },
        { binding: 4, resource: { buffer: this.pyr0! } }
      ]
    });

    const pyr1Bg = this.device.createBindGroup({
      label: "SunShadow/pyr1-g0",
      layout: pyrDownEntry!.layouts![0]!,
      entries: [
        { binding: 0, resource: { buffer: this.pyr1DimsBuffer! } },
        { binding: 1, resource: { buffer: this.pyr0! } },
        { binding: 2, resource: { buffer: this.pyr1! } }
      ]
    });

    const pyr2Bg = this.device.createBindGroup({
      label: "SunShadow/pyr2-g0",
      layout: pyrDownEntry!.layouts![0]!,
      entries: [
        { binding: 0, resource: { buffer: this.pyr2DimsBuffer! } },
        { binding: 1, resource: { buffer: this.pyr1! } },
        { binding: 2, resource: { buffer: this.pyr2! } }
      ]
    });

    const sigmaEntries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: inputs.settings } },
      ...(hasRt2 ? [{ binding: 1, resource: rt2View }] : []),
      { binding: 2, resource: contactDepthView },
      { binding: 3, resource: { buffer: this.paramsBuffer! } },
      { binding: 4, resource: { buffer: currHistoryBuf } },
      { binding: 5, resource: { buffer: this.dilatedMeta! } },
      { binding: 6, resource: { buffer: this.pyr0! } },
      { binding: 7, resource: { buffer: this.pyr1! } },
      { binding: 8, resource: { buffer: this.pyr2! } },
      ...(useTint ? [{ binding: 9, resource: { buffer: currTintBuf! } }] : []),
      { binding: 10, resource: outView }
    ];
    const sigmaBg = this.device.createBindGroup({
      label: "SunShadow/sigma-g0",
      layout: sigmaEntry!.layouts![0]!,
      entries: sigmaEntries
    });

    const [, , p1w, p1h, p2w, p2h] = this.pyrDims;

    const pass3 = beginNativeComputePass(command, SCOPE_SUN_SHADOW_SIGMA, {
      label: "SunShadow/SIGMA-Pyramid"
    });
    pass3.setPipeline(temporalEntry!.pipeline!);
    pass3.setBindGroup(0, temporalBg);
    pass3.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));

    pass3.setPipeline(dilateEntry!.pipeline!);
    pass3.setBindGroup(0, dilateBg);
    pass3.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));

    pass3.setPipeline(pyrDownEntry!.pipeline!);
    pass3.setBindGroup(0, pyr1Bg);
    pass3.dispatchWorkgroups(Math.ceil(p1w / 8), Math.ceil(p1h / 8));

    pass3.setBindGroup(0, pyr2Bg);
    pass3.dispatchWorkgroups(Math.ceil(p2w / 8), Math.ceil(p2h / 8));

    pass3.setPipeline(sigmaEntry!.pipeline!);
    pass3.setBindGroup(0, sigmaBg);
    pass3.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
    pass3.end();

    this.historyIndex = currIdx;
    this.historyValid = true;
    this.prevJitter = [currJitter[0], currJitter[1]];
    return true;
  }

  destroy(): void {
    this.releaseResources();
    this.classifyPipelines.clear();
    this.cwbvhPipelines.clear();
    this.temporalPipelines.clear();
    this.sigmaPipelines.clear();
    this.dilatePyr0Pipeline = null;
    this.pyrDownPipeline = null;
  }
}

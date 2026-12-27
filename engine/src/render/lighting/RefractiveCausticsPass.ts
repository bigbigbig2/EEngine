import { core8WindLayout } from "./Core8GeometryProfile.js";
/**
 * M5 On-Demand Per-Object Arbitrary-Triangle-Mesh Refractive Caustics Pass
 * (`Caustics/RefractivePhotonSplat`, Scope 384 + `Caustics/BilateralResolve`, Scope 385).
 *
 * Strictly `0 Pass / 0 B` when no solid shadow-casting refractive transmission exists or when neither
 * solar nor punctual illumination overlaps active casters.
 * WebGPU Core (`maxStorageBuffersPerShaderStage <= 8`) compliant (`5 <= 8` storage buffers).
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
  packRefractiveCausticsParams,
  REFRACTIVE_CAUSTICS_GRID_DIM,
  REFRACTIVE_CAUSTICS_MAX_EMITTERS,
  REFRACTIVE_CAUSTICS_PARAMS_BYTES,
  REFRACTIVE_CAUSTICS_RESOLVE_WGSL,
  refractiveCausticsSplatWgsl,
  type RefractiveCausticEmitterGpuJob
} from "../../shaders/lighting/refractive_caustics.js";
import type { SolidGlassPunctualLightInput } from "../../shaders/lighting/solid_glass_refraction.js";
import { GI_MAX_MASK_CONTINUATION_STEPS } from "../../shaders/gi/gi_mask_continuation.js";
import type { ActiveCoverageMaterials } from "../WorldSceneQuery.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";
import { RefractiveCausticsAlphaContinuation } from "./RefractiveCausticsAlphaContinuation.js";

const COMPUTE = 4;
const CAUSTIC_ACTIVE_TILES_DIM = 256;
const CAUSTIC_ACTIVE_TILES_BYTES = CAUSTIC_ACTIVE_TILES_DIM * CAUSTIC_ACTIVE_TILES_DIM * 4;
const CAUSTIC_INDIRECT_BYTES = 16;
const CAUSTIC_INDIRECT_INIT = new Uint32Array([0, 1, 1, 0]);
const MAX_CAUSTICS_ALPHA_SLICE_PHOTONS = 16384;

export interface CausticsAlphaContinuationTelemetry {
  readonly active: boolean;
  readonly maxPhotons: number;
  readonly sliceCapacity: number;
  readonly encodedSlices: number;
  readonly wavesPerSlice: number;
  readonly scratchBytes: number;
}

export type RefractiveCausticsOutcome =
  | "encoded"
  | "encoded-culled"
  | "demand-culled"
  | "no-demand"
  | "known-zero"
  | "pending-dependency"
  | "unsupported-capability";

export interface RefractiveCausticsEncodeResult {
  readonly encoded: boolean;
  readonly outcome: RefractiveCausticsOutcome;
  readonly qualification:
    | "exact-complete"
    | "no-demand"
    | "known-zero"
    | "provisional-approx"
    | "pending"
    | "unsupported";
  readonly emitterCount: number;
  readonly casterCount: number;
  readonly totalCasterCount: number;
  readonly rangeCulledCasterCount: number;
  readonly thresholdCulledEmitterCount: number;
  readonly capTruncatedEmitterCount: number;
  readonly commandId?: number | null;
  readonly gpuVerified: boolean;
  readonly gpuPendingCount: number | null;
  readonly reason: string | null;
}

export interface RefractiveCasterWorldBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  /** True when this caster is a single non-overlapping convex solid (exiting photons cannot re-enter glass). */
  readonly singleConvex?: boolean;
  /** True when no opaque shadow-casting AABB intersects the solar extrusion above this caster. */
  readonly sunUnoccluded?: boolean;
  /** Optional nearby opaque shadow-caster AABBs for exact O(1) punctual light occlusion pre-check. */
  readonly opaqueBlockers?: readonly (readonly [number, number, number, number, number, number])[];
}

export interface RefractiveCausticsEncodeInput {
  readonly command: GPUCommandContext;
  readonly width: number;
  readonly height: number;
  readonly viewProjection: Float32Array;
  readonly inverseViewProjection: Float32Array;
  readonly cameraPosition?: readonly [number, number, number];
  readonly sunDirectionToLight: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  readonly sunActive?: boolean;
  readonly punctualLights?: readonly SolidGlassPunctualLightInput[];
  readonly preExposure: number;
  readonly casterBounds?: RefractiveCasterWorldBounds | null;
  readonly casters?: readonly RefractiveCasterWorldBounds[];
  readonly deferredRt0: GPUTexture;
  readonly deferredRt2?: GPUTexture | null;
  readonly sceneDepth: GPUTexture;
  readonly hdrIn: GPUTexture;
  readonly hdrOut: GPUTexture;
  readonly shadowQuery: GiSceneQuery;
  readonly coverageMaterials?: ActiveCoverageMaterials | null;
  readonly hasMaskedMaterials?: boolean;
  readonly gridDim?: number;
  readonly revertSingleUnionGrid?: boolean;
  readonly disableDemandCulling?: boolean;
  readonly preCulledCasterCount?: number;
  readonly preCulledEmitterCount?: number;
}

interface CausticsPipelines {
  readonly splatG0Layout: GPUBindGroupLayout;
  readonly splatG1Layout: GPUBindGroupLayout;
  readonly resolveLayout: GPUBindGroupLayout;
  readonly splatPipeline: GPUComputePipeline;
  readonly resolvePipeline: GPUComputePipeline;
}

function buildLightBasis(
  lightDirToScene: readonly [number, number, number]
): {
  readonly dir: readonly [number, number, number];
  readonly u: readonly [number, number, number];
  readonly v: readonly [number, number, number];
} {
  const len = Math.hypot(lightDirToScene[0], lightDirToScene[1], lightDirToScene[2]);
  const dz: [number, number, number] =
    len > 1e-8 ? [lightDirToScene[0] / len, lightDirToScene[1] / len, lightDirToScene[2] / len] : [0, -1, 0];
  const up: [number, number, number] = Math.abs(dz[1]) < 0.95 ? [0, 1, 0] : [1, 0, 0];
  const ux = up[1] * dz[2] - up[2] * dz[1];
  const uy = up[2] * dz[0] - up[0] * dz[2];
  const uz = up[0] * dz[1] - up[1] * dz[0];
  const uLen = Math.max(Math.hypot(ux, uy, uz), 1e-8);
  const u: [number, number, number] = [ux / uLen, uy / uLen, uz / uLen];
  const v: [number, number, number] = [
    dz[1] * u[2] - dz[2] * u[1],
    dz[2] * u[0] - dz[0] * u[2],
    dz[0] * u[1] - dz[1] * u[0]
  ];
  return { dir: dz, u, v };
}

/**
 * Merges overlapping or nested caster AABBs (e.g., outer + inner nested vessels) so photons
 * traverse all nested layers once without double-counting, while keeping spatially separate
 * objects in tight independent grids.
 */
export function mergeOverlappingCasterBounds(
  rawCasters: readonly RefractiveCasterWorldBounds[],
  padM = 0.04
): RefractiveCasterWorldBounds[] {
  const valid: Array<{
    min: [number, number, number];
    max: [number, number, number];
    singleConvex: boolean;
    sunUnoccluded: boolean;
    opaqueBlockers?: readonly (readonly [number, number, number, number, number, number])[];
  }> = [];
  for (const c of rawCasters) {
    if (c.min[0] <= c.max[0] && c.min[1] <= c.max[1] && c.min[2] <= c.max[2]) {
      valid.push({
        min: [c.min[0], c.min[1], c.min[2]],
        max: [c.max[0], c.max[1], c.max[2]],
        singleConvex: c.singleConvex === true,
        sunUnoccluded: c.sunUnoccluded === true,
        opaqueBlockers: c.opaqueBlockers
      });
    }
  }
  let mergedAny = true;
  while (mergedAny && valid.length > 1) {
    mergedAny = false;
    for (let i = 0; i < valid.length; i++) {
      const a = valid[i]!;
      for (let j = i + 1; j < valid.length; j++) {
        const b = valid[j]!;
        const overlaps =
          a.min[0] - padM <= b.max[0] &&
          a.max[0] + padM >= b.min[0] &&
          a.min[1] - padM <= b.max[1] &&
          a.max[1] + padM >= b.min[1] &&
          a.min[2] - padM <= b.max[2] &&
          a.max[2] + padM >= b.min[2];
        if (overlaps) {
          a.min[0] = Math.min(a.min[0], b.min[0]);
          a.min[1] = Math.min(a.min[1], b.min[1]);
          a.min[2] = Math.min(a.min[2], b.min[2]);
          a.max[0] = Math.max(a.max[0], b.max[0]);
          a.max[1] = Math.max(a.max[1], b.max[1]);
          a.max[2] = Math.max(a.max[2], b.max[2]);
          a.singleConvex = false;
          a.sunUnoccluded = a.sunUnoccluded && b.sunUnoccluded;
          valid.splice(j, 1);
          mergedAny = true;
          break;
        }
      }
      if (mergedAny) {
        break;
      }
    }
  }
  return valid;
}

export class RefractiveCausticsPass {
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly tracked = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly paramsData = new ArrayBuffer(REFRACTIVE_CAUSTICS_PARAMS_BYTES);

  private readonly pipelineStates = new Map<string, CausticsPipelines>();
  private readonly pipelineReady = new Map<string, Promise<void>>();
  private accumBuf: GPUBuffer | null = null;
  private accumBytes = 0;
  private tileWordsBuf: GPUBuffer | null = null;
  private tileWordsBytes = 0;
  private indirectBuf: GPUBuffer | null = null;
  private activeTilesTex: GPUTexture | null = null;
  private activeTilesView: GPUTextureView | null = null;
  private paramsBuf: GPUBuffer | null = null;
  private fallbackRt2Tex: GPUTexture | null = null;
  private alphaContinuation: RefractiveCausticsAlphaContinuation | null = null;
  private alphaContinuationPending: Promise<void> | null = null;
  private alphaContinuationKey = "";
  private alphaTelemetry: CausticsAlphaContinuationTelemetry = {
    active: false,
    maxPhotons: 0,
    sliceCapacity: 0,
    encodedSlices: 0,
    wavesPerSlice: 0,
    scratchBytes: 0
  };
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get lastAlphaContinuationTelemetry(): CausticsAlphaContinuationTelemetry {
    return this.alphaTelemetry;
  }

  get accumBuffer(): GPUBuffer | null {
    return this.accumBuf;
  }

  get allocatedBytes(): number {
    return (
      (this.accumBuf !== null ? this.accumBytes : 0) +
      (this.tileWordsBuf !== null ? this.tileWordsBytes : 0) +
      (this.indirectBuf !== null ? CAUSTIC_INDIRECT_BYTES : 0) +
      (this.activeTilesTex !== null ? CAUSTIC_ACTIVE_TILES_BYTES : 0) +
      (this.paramsBuf !== null ? REFRACTIVE_CAUSTICS_PARAMS_BYTES : 0) +
      (this.fallbackRt2Tex !== null ? 8 : 0) +
      (this.alphaContinuation?.byteLength ?? 0)
    );
  }

  private retireAlphaContinuation(): void {
    this.alphaContinuationKey = "";
    this.alphaContinuationPending = null;
    if (this.alphaContinuation !== null) {
      const stale = this.alphaContinuation;
      this.alphaContinuation = null;
      void stale.retire().catch(() => undefined);
    }
    this.alphaTelemetry = {
      active: false,
      maxPhotons: 0,
      sliceCapacity: 0,
      encodedSlices: 0,
      wavesPerSlice: 0,
      scratchBytes: 0
    };
  }

  private ensureAlphaContinuation(
    totalPhotons: number,
    materialsCapacity: number,
    bankCount: number,
    withWpo = false,
    partial = false
  ): RefractiveCausticsAlphaContinuation | null {
    if (this.destroyed || this.device.limits.maxStorageBuffersPerShaderStage < 8) {
      return null;
    }
    const maxPhotons = Math.max(16384, totalPhotons);
    const sliceCapacity = Math.max(
      64,
      Math.min(MAX_CAUSTICS_ALPHA_SLICE_PHOTONS, maxPhotons, materialsCapacity)
    );
    const waves = GI_MAX_MASK_CONTINUATION_STEPS;
    if (
      this.alphaContinuation !== null &&
      this.alphaContinuation.maxPhotons >= totalPhotons &&
      this.alphaContinuation.sliceCapacity <= materialsCapacity &&
      this.alphaContinuation.bankCount === bankCount &&
      this.alphaContinuation.withWpo === withWpo && this.alphaContinuation.partial === partial &&
      this.alphaContinuation.waveCapacity >= waves
    ) {
      return this.alphaContinuation;
    }
    const key = `${maxPhotons}/${sliceCapacity}/${waves}/${bankCount}/${withWpo}/${partial}`;
    if (this.alphaContinuationPending !== null && this.alphaContinuationKey === key) {
      return null;
    }
    this.alphaContinuationKey = key;
    const maxBytes = RefractiveCausticsAlphaContinuation.estimateBytes(
      this.device,
      maxPhotons,
      sliceCapacity,
      waves
    );
    const pending = RefractiveCausticsAlphaContinuation.create(
      this.device,
      maxPhotons,
      sliceCapacity,
      waves,
      maxBytes,
      bankCount,
      this.accounting, withWpo, partial
    )
      .then((owner) => {
        if (this.destroyed || this.alphaContinuationKey !== key) {
          void owner.retire().catch(() => undefined);
          return;
        }
        const prev = this.alphaContinuation;
        this.alphaContinuation = owner;
        if (prev !== null) {
          void prev.retire().catch(() => undefined);
        }
      })
      .catch(() => {
        if (this.alphaContinuationKey === key) {
          this.alphaContinuationKey = "";
        }
      })
      .finally(() => {
        if (this.alphaContinuationPending === pending) {
          this.alphaContinuationPending = null;
        }
      });
    this.alphaContinuationPending = pending;
    return null;
  }

  private track(res: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number, label: string): void {
    if (this.accounting !== undefined) {
      this.tracked.set(
        res,
        this.accounting.created({
          kind,
          owner: "RefractiveCausticsPass",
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

  /** Strictly releases all GPU buffers (`0 B`) when no refractive casters are active. */
  releaseResources(immediate = false): void {
    this.retireAlphaContinuation();
    if (
      this.accumBuf === null &&
      this.tileWordsBuf === null &&
      this.indirectBuf === null &&
      this.activeTilesTex === null &&
      this.paramsBuf === null &&
      this.fallbackRt2Tex === null
    ) {
      return;
    }
    this.releaseTracked(this.accumBuf, immediate);
    this.releaseTracked(this.tileWordsBuf, immediate);
    this.releaseTracked(this.indirectBuf, immediate);
    this.releaseTracked(this.activeTilesTex, immediate);
    this.releaseTracked(this.paramsBuf, immediate);
    this.releaseTracked(this.fallbackRt2Tex, immediate);
    this.accumBuf = null;
    this.accumBytes = 0;
    this.tileWordsBuf = null;
    this.tileWordsBytes = 0;
    this.indirectBuf = null;
    this.activeTilesTex = null;
    this.activeTilesView = null;
    this.paramsBuf = null;
    this.fallbackRt2Tex = null;
    this.lastPendingBufferValue = null;
    this.bindGroups.clear();
  }

  private ensureResources(width: number, height: number): {
    readonly accumBuf: GPUBuffer;
    readonly tileWordsBuf: GPUBuffer;
    readonly indirectBuf: GPUBuffer;
    readonly activeTilesView: GPUTextureView;
    readonly paramsBuf: GPUBuffer;
    readonly fallbackRt2Tex: GPUTexture;
  } {
    const halfW = Math.max(1, (width + 1) >>> 1);
    const halfH = Math.max(1, (height + 1) >>> 1);
    const neededBytes = halfW * halfH * 12;
    if (this.accumBuf === null || this.accumBytes !== neededBytes) {
      this.releaseTracked(this.accumBuf, false);
      this.accumBuf = this.device.createBuffer({
        label: `RefractiveCaustics/accum ${halfW}x${halfH}`,
        size: neededBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
      this.accumBytes = neededBytes;
      this.track(this.accumBuf, "buffer", neededBytes, this.accumBuf.label);
      this.bindGroups.clear();
    }
    const tilesW = Math.max(1, Math.ceil(width / 8));
    const tilesH = Math.max(1, Math.ceil(height / 8));
    const neededTileWordsBytes = Math.max(16, Math.ceil((tilesW * tilesH) / 32) * 4);
    if (this.tileWordsBuf === null || this.tileWordsBytes !== neededTileWordsBytes) {
      this.releaseTracked(this.tileWordsBuf, false);
      this.tileWordsBuf = this.device.createBuffer({
        label: `RefractiveCaustics/tile bitmap ${tilesW}x${tilesH}`,
        size: neededTileWordsBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.tileWordsBytes = neededTileWordsBytes;
      this.track(this.tileWordsBuf, "buffer", neededTileWordsBytes, this.tileWordsBuf.label);
      this.bindGroups.clear();
    }
    if (this.indirectBuf === null) {
      this.indirectBuf = this.device.createBuffer({
        label: "RefractiveCaustics/indirect args",
        size: CAUSTIC_INDIRECT_BYTES,
        usage:
          GPUBufferUsage.STORAGE |
          GPUBufferUsage.INDIRECT |
          GPUBufferUsage.COPY_DST |
          GPUBufferUsage.COPY_SRC
      });
      this.track(this.indirectBuf, "buffer", CAUSTIC_INDIRECT_BYTES, this.indirectBuf.label);
      this.bindGroups.clear();
    }
    if (this.activeTilesTex === null) {
      this.activeTilesTex = this.device.createTexture({
        label: "RefractiveCaustics/active tiles 256x256 r32uint",
        size: [CAUSTIC_ACTIVE_TILES_DIM, CAUSTIC_ACTIVE_TILES_DIM],
        format: "r32uint",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
      this.track(this.activeTilesTex, "texture", CAUSTIC_ACTIVE_TILES_BYTES, this.activeTilesTex.label);
      this.activeTilesView = this.activeTilesTex.createView();
      this.bindGroups.clear();
    }
    if (this.paramsBuf === null) {
      this.paramsBuf = this.device.createBuffer({
        label: "RefractiveCaustics/params",
        size: REFRACTIVE_CAUSTICS_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.track(this.paramsBuf, "buffer", REFRACTIVE_CAUSTICS_PARAMS_BYTES, this.paramsBuf.label);
      this.bindGroups.clear();
    }
    if (this.fallbackRt2Tex === null) {
      this.fallbackRt2Tex = this.device.createTexture({
        label: "RefractiveCaustics/fallback-rt2",
        size: [1, 1, 1],
        format: "rg32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      this.track(this.fallbackRt2Tex, "texture", 8, this.fallbackRt2Tex.label);
    }
    return {
      accumBuf: this.accumBuf,
      tileWordsBuf: this.tileWordsBuf,
      indirectBuf: this.indirectBuf,
      activeTilesView: this.activeTilesView!,
      paramsBuf: this.paramsBuf,
      fallbackRt2Tex: this.fallbackRt2Tex
    };
  }

  prepare(priority = PipelineCompilationPriority.Normal, withWpo = false, partial = false): Promise<void> {
    if (this.destroyed || this.device.limits.maxStorageBuffersPerShaderStage < 7) {
      return Promise.resolve();
    }
    const key = `${withWpo}/${partial}`;
    const existing = this.pipelineReady.get(key);
    if (existing !== undefined) return existing;
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const splatG0Layout = this.device.createBindGroupLayout({
      label: "RefractiveCaustics/splat g0",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 2, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 3, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 4, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 5, visibility: COMPUTE, storageTexture: { format: "r32uint", access: "write-only" } }
      ]
    });
    const splatG1Layout = this.device.createBindGroupLayout({
      label: "RefractiveCaustics/splat g1-core8-cwbvh8",
      entries: [
        read(0),
        partial ? { binding: 1, visibility: COMPUTE, buffer: { type: "storage" } } : read(1),
        read(2),
        read(3),
        { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } },
        ...core8WindLayout(withWpo)
      ]
    });
    const resolveLayout = this.device.createBindGroupLayout({
      label: "RefractiveCaustics/resolve g0",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 2, visibility: COMPUTE, texture: { sampleType: "uint" } },
        { binding: 3, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 4, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 6, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        { binding: 7, visibility: COMPUTE, texture: { sampleType: "uint" } }
      ]
    });

    const queue = PipelineCompilationQueue.forDevice(this.device);
    const splatMod = this.device.createShaderModule({
      label: "RefractiveCaustics/splat",
      code: refractiveCausticsSplatWgsl(withWpo, partial)
    });
    const resolveMod = this.device.createShaderModule({
      label: "RefractiveCaustics/resolve",
      code: REFRACTIVE_CAUSTICS_RESOLVE_WGSL
    });
    const splatTracked = queue.runTracked(
      () =>
        this.device.createComputePipelineAsync({
          label: "Caustics/RefractivePhotonSplat",
          layout: this.device.createPipelineLayout({ bindGroupLayouts: [splatG0Layout, splatG1Layout] }),
          compute: { module: splatMod, entryPoint: "main" }
        }),
      { label: "Caustics/RefractivePhotonSplat", caller: "RefractiveCausticsPass", phase: "glass-caustics", priority }
    );
    const resolveTracked = queue.runTracked(
      () =>
        this.device.createComputePipelineAsync({
          label: "Caustics/BilateralResolve",
          layout: this.device.createPipelineLayout({ bindGroupLayouts: [resolveLayout] }),
          compute: { module: resolveMod, entryPoint: "main" }
        }),
      {
        label: "Caustics/BilateralResolve",
        caller: "RefractiveCausticsPass",
        phase: "glass-caustics",
        priority,
        dependencies: [splatTracked.jobId]
      }
    );
    const ready = Promise.all([splatTracked.promise, resolveTracked.promise])
      .then(([splatPipeline, resolvePipeline]) => {
        this.pipelineStates.set(key, { splatG0Layout, splatG1Layout, resolveLayout, splatPipeline, resolvePipeline });
      })
      .catch((error) => {
        this.pipelineReady.delete(key);
        throw error;
      });
    this.pipelineReady.set(key, ready);
    return ready;
  }

  private lastEncodeResultValue: RefractiveCausticsEncodeResult | null = null;
  private lastPendingBufferValue: Readonly<{
    readonly buffer: GPUBuffer;
    readonly byteOffset: number;
    readonly commandId: number;
  }> | null = null;

  get lastEncodeResult(): RefractiveCausticsEncodeResult | null {
    return this.lastEncodeResultValue;
  }

  get lastOpticalPendingBuffer(): Readonly<{
    readonly buffer: GPUBuffer;
    readonly byteOffset: number;
    readonly commandId: number;
  }> | null {
    return this.lastPendingBufferValue;
  }

  resolveGpuQualification(
    commandId: number,
    gpuPendingCount: number | null,
    failureReason?: string | null
  ): RefractiveCausticsEncodeResult | null {
    const cur = this.lastEncodeResultValue;
    if (!cur || (cur.commandId !== null && cur.commandId !== undefined && cur.commandId !== commandId)) {
      return null;
    }
    const validCount =
      gpuPendingCount !== null &&
      Number.isSafeInteger(gpuPendingCount) &&
      gpuPendingCount >= 0;
    const hasPendingFailure =
      !validCount || gpuPendingCount! > 0 || Boolean(failureReason);
    const upgradesToExact =
      !hasPendingFailure && cur.encoded && cur.outcome === "encoded";
    const nextQualification: RefractiveCausticsEncodeResult["qualification"] =
      hasPendingFailure
        ? cur.qualification === "unsupported"
          ? "unsupported"
          : "pending"
        : upgradesToExact
          ? "exact-complete"
          : cur.qualification;
    const nextReason = hasPendingFailure
      ? (failureReason ??
         (!validCount
           ? "caustics GPU pending counter readback unavailable"
           : "refractive caustics GPU trace left unresolved geometry, coverage, or continuation overflow"))
      : upgradesToExact
        ? null
        : cur.reason;
    const updated: RefractiveCausticsEncodeResult = Object.freeze({
      ...cur,
      qualification: nextQualification,
      gpuVerified: validCount,
      gpuPendingCount: validCount ? gpuPendingCount! : null,
      reason: nextReason
    });
    this.lastEncodeResultValue = updated;
    return updated;
  }

  encode(input: RefractiveCausticsEncodeInput): boolean {
    return this.encodeDetailed(input).encoded;
  }

  encodeDetailed(input: RefractiveCausticsEncodeInput): RefractiveCausticsEncodeResult {
    this.lastPendingBufferValue = null;
    const rawCommandId = (input.command as { readonly id?: number }).id;
    const commandId = Number.isSafeInteger(rawCommandId) ? rawCommandId! : null;
    const preCulledCasters = Math.max(0, input.preCulledCasterCount ?? 0);
    const preCulledEmitters = Math.max(0, input.preCulledEmitterCount ?? 0);
    const disableDemandCulling = input.disableDemandCulling === true;
    const finish = (
      encoded: boolean,
      outcome: RefractiveCausticsOutcome,
      qualification: RefractiveCausticsEncodeResult["qualification"],
      casterCount: number,
      emitterCount: number,
      reason: string | null,
      counts?: {
        readonly totalCasterCount?: number;
        readonly rangeCulledCasterCount?: number;
        readonly thresholdCulledEmitterCount?: number;
        readonly capTruncatedEmitterCount?: number;
      }
    ): RefractiveCausticsEncodeResult => {
      const syncZeroVerified = !encoded && (outcome === "no-demand" || outcome === "known-zero");
      const result = Object.freeze({
        encoded,
        outcome,
        qualification,
        emitterCount,
        casterCount,
        totalCasterCount: counts?.totalCasterCount ?? casterCount + preCulledCasters,
        rangeCulledCasterCount: counts?.rangeCulledCasterCount ?? preCulledCasters,
        thresholdCulledEmitterCount: counts?.thresholdCulledEmitterCount ?? preCulledEmitters,
        capTruncatedEmitterCount: counts?.capTruncatedEmitterCount ?? 0,
        commandId,
        gpuVerified: syncZeroVerified,
        gpuPendingCount: syncZeroVerified ? 0 : null,
        reason
      });
      this.lastEncodeResultValue = result;
      return result;
    };

    if (this.destroyed || this.device.limits.maxStorageBuffersPerShaderStage < 7) {
      return finish(
        false,
        "unsupported-capability",
        "unsupported",
        0,
        0,
        this.destroyed
          ? "caustics pass destroyed"
          : "device maxStorageBuffersPerShaderStage < 7 required for refractive caustics"
      );
    }
    if (!input.shadowQuery.shadowInlineReady) {
      return finish(
        false,
        "pending-dependency",
        "pending",
        0,
        0,
        "inline world shadow query not ready for caustics"
      );
    }
    const withWpo = input.shadowQuery.hasWindGeometry;
    const partial = input.shadowQuery.hasMissingSubtrees;
    if (withWpo && (!input.shadowQuery.wpoAuxiliaryReady || input.shadowQuery.windBindings(input.command) === undefined)) {
      return finish(
        false,
        "pending-dependency",
        "pending",
        0,
        0,
        "wind WPO auxiliary bindings pending for caustics"
      );
    }
    const pipelineState = this.pipelineStates.get(`${withWpo}/${partial}`);
    if (pipelineState === undefined) {
      void this.prepare(PipelineCompilationPriority.Material, withWpo, partial).catch(() => undefined);
      return finish(
        false,
        "pending-dependency",
        "pending",
        0,
        0,
        "caustics compute pipelines compiling"
      );
    }

    const rawCasters: RefractiveCasterWorldBounds[] =
      !input.revertSingleUnionGrid && input.casters !== undefined && input.casters.length > 0
        ? [...input.casters]
        : input.casterBounds
          ? [input.casterBounds]
          : [];
    const mergedCasters = input.revertSingleUnionGrid
      ? input.casterBounds
        ? [input.casterBounds]
        : []
      : mergeOverlappingCasterBounds(rawCasters, 0.04);
    const totalCasterCount = mergedCasters.length + preCulledCasters;
    if (totalCasterCount === 0) {
      return finish(
        false,
        "no-demand",
        "no-demand",
        0,
        0,
        "no active refractive caustic casters",
        {
          totalCasterCount: 0,
          rangeCulledCasterCount: 0,
          thresholdCulledEmitterCount: 0,
          capTruncatedEmitterCount: 0
        }
      );
    }

    const sunPeak = Math.max(input.sunIrradiance[0], input.sunIrradiance[1], input.sunIrradiance[2]);
    const sunPhysicallyPositive = input.sunActive !== false && sunPeak > 0;
    const hasSun = disableDemandCulling
      ? sunPhysicallyPositive
      : input.sunActive !== false && sunPeak > 1e-4;
    const punctual = input.punctualLights ?? [];
    const hasPositivePunctual = punctual.some(
      (light) => Math.max(light.colorIntensity[0], light.colorIntensity[1], light.colorIntensity[2]) > 0
    );
    const casterHasPhysicalLightSupport = (box: RefractiveCasterWorldBounds): boolean => {
      if (sunPhysicallyPositive || preCulledEmitters > 0) {
        return true;
      }
      const cx = 0.5 * (box.min[0] + box.max[0]);
      const cy = 0.5 * (box.min[1] + box.max[1]);
      const cz = 0.5 * (box.min[2] + box.max[2]);
      const halfDiag =
        0.5 *
        Math.hypot(box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]);
      for (const light of punctual) {
        const peakI = Math.max(light.colorIntensity[0], light.colorIntensity[1], light.colorIntensity[2]);
        if (!(peakI > 0)) {
          continue;
        }
        const dx = cx - light.position[0];
        const dy = cy - light.position[1];
        const dz = cz - light.position[2];
        const distCenter = Math.hypot(dx, dy, dz);
        if (distCenter - halfDiag > light.range) {
          continue;
        }
        if (light.isSpot && distCenter > 1e-6) {
          const basis = buildLightBasis([dx / distCenter, dy / distCenter, dz / distCenter]);
          const spotLen = Math.max(
            Math.hypot(light.direction[0], light.direction[1], light.direction[2]),
            1e-6
          );
          const sx = light.direction[0] / spotLen;
          const sy = light.direction[1] / spotLen;
          const sz = light.direction[2] / spotLen;
          const cosCenter = basis.dir[0] * sx + basis.dir[1] * sy + basis.dir[2] * sz;
          const sinHalfSubtend = Math.min(0.98, halfDiag / Math.max(distCenter, 1e-3));
          const maxCosPossible = Math.cos(
            Math.max(0, Math.acos(Math.min(Math.max(cosCenter, -1), 1)) - Math.asin(sinHalfSubtend))
          );
          if (maxCosPossible < light.cosOuter) {
            continue;
          }
        }
        return true;
      }
      return false;
    };

    const camPos = input.cameraPosition;
    const casters: RefractiveCasterWorldBounds[] = [];
    let culledIlluminatedCasterCount =
      preCulledCasters > 0 && (sunPhysicallyPositive || hasPositivePunctual || preCulledEmitters > 0)
        ? preCulledCasters
        : 0;
    let rangeCulledCasterCount = preCulledCasters;
    for (const box of mergedCasters) {
      if (!input.revertSingleUnionGrid && !disableDemandCulling && camPos !== undefined) {
        const cx = 0.5 * (box.min[0] + box.max[0]);
        const cy = 0.5 * (box.min[1] + box.max[1]);
        const cz = 0.5 * (box.min[2] + box.max[2]);
        if (Math.hypot(cx - camPos[0], cy - camPos[1], cz - camPos[2]) > 22.0) {
          rangeCulledCasterCount++;
          if (casterHasPhysicalLightSupport(box)) {
            culledIlluminatedCasterCount++;
          }
          continue;
        }
      }
      casters.push(box);
    }

    let thresholdCulledEmitterCount = preCulledEmitters;
    let capTruncatedEmitterCount = 0;
    if (sunPhysicallyPositive && !hasSun && casters.length > 0) {
      thresholdCulledEmitterCount += casters.length;
    }

    if (casters.length === 0) {
      const counts = {
        totalCasterCount,
        rangeCulledCasterCount,
        thresholdCulledEmitterCount,
        capTruncatedEmitterCount
      };
      if (culledIlluminatedCasterCount > 0 || thresholdCulledEmitterCount > 0) {
        return finish(
          false,
          "demand-culled",
          "provisional-approx",
          0,
          0,
          "physically illuminated refractive caustic casters culled by camera distance heuristic",
          counts
        );
      }
      return finish(
        false,
        "known-zero",
        "known-zero",
        0,
        0,
        "no active solar or punctual illumination for refractive casters",
        counts
      );
    }

    if (!sunPhysicallyPositive && !hasPositivePunctual && preCulledEmitters === 0) {
      return finish(
        false,
        "known-zero",
        "known-zero",
        casters.length,
        0,
        "no active solar or punctual illumination for refractive casters",
        {
          totalCasterCount,
          rangeCulledCasterCount,
          thresholdCulledEmitterCount,
          capTruncatedEmitterCount
        }
      );
    }

    const baseGridDim =
      input.gridDim ??
      (casters.length <= 2 ? REFRACTIVE_CAUSTICS_GRID_DIM : casters.length <= 5 ? 112 : 96);
    const gridDim = Math.max(16, baseGridDim >>> 0);
    const emitters: RefractiveCausticEmitterGpuJob[] = [];

    if (hasSun) {
      const sunToScene: [number, number, number] = [
        -input.sunDirectionToLight[0],
        -input.sunDirectionToLight[1],
        -input.sunDirectionToLight[2]
      ];
      const basis = buildLightBasis(sunToScene);
      for (const box of casters) {
        if (emitters.length >= REFRACTIVE_CAUSTICS_MAX_EMITTERS) {
          capTruncatedEmitterCount++;
          continue;
        }
        let uMin = Infinity;
        let uMax = -Infinity;
        let vMin = Infinity;
        let vMax = -Infinity;
        let zMin = Infinity;
        let zMax = -Infinity;
        for (let cx = 0; cx < 2; cx++) {
          const px = cx === 0 ? box.min[0] : box.max[0];
          for (let cy = 0; cy < 2; cy++) {
            const py = cy === 0 ? box.min[1] : box.max[1];
            for (let cz = 0; cz < 2; cz++) {
              const pz = cz === 0 ? box.min[2] : box.max[2];
              const pu = px * basis.u[0] + py * basis.u[1] + pz * basis.u[2];
              const pv = px * basis.v[0] + py * basis.v[1] + pz * basis.v[2];
              const pzProj = px * basis.dir[0] + py * basis.dir[1] + pz * basis.dir[2];
              if (pu < uMin) uMin = pu;
              if (pu > uMax) uMax = pu;
              if (pv < vMin) vMin = pv;
              if (pv > vMax) vMax = pv;
              if (pzProj < zMin) zMin = pzProj;
              if (pzProj > zMax) zMax = pzProj;
            }
          }
        }
        const pad = 0.03;
        const spanU = Math.max(uMax - uMin + pad * 2, 0.05);
        const spanV = Math.max(vMax - vMin + pad * 2, 0.05);
        const uMid = 0.5 * (uMin + uMax);
        const vMid = 0.5 * (vMin + vMax);
        // Start directional sun photons directly in front of the target caster AABB (zMin - 0.08 m):
        // miss rays exit immediately without traversing 48 m of empty world, and only caster hits test
        // upstream sun occlusion via fast anyHit CWBVH!
        const zStart = input.revertSingleUnionGrid ? zMin - 48.0 : zMin - 0.08;
        const maxTraceDistM = Math.max(zMax - zStart + 0.12, 0.35);
        const origin: [number, number, number] = [
          basis.u[0] * uMid + basis.v[0] * vMid + basis.dir[0] * zStart,
          basis.u[1] * uMid + basis.v[1] * vMid + basis.dir[1] * zStart,
          basis.u[2] * uMid + basis.v[2] * vMid + basis.dir[2] * zStart
        ];
        const boxPad = 0.015;
        emitters.push({
          origin,
          cellMeasure: (spanU * spanV) / (gridDim * gridDim),
          basisU: basis.u,
          spanU,
          basisV: basis.v,
          spanV,
          basisDir: basis.dir,
          maxTraceOrRangeM: maxTraceDistM,
          radiometry: input.sunIrradiance,
          isPunctual: false,
          ...(input.revertSingleUnionGrid
            ? {}
            : {
                boxMin: [box.min[0] - boxPad, box.min[1] - boxPad, box.min[2] - boxPad] as const,
                boxMax: [box.max[0] + boxPad, box.max[1] + boxPad, box.max[2] + boxPad] as const,
                singleConvex: box.singleConvex === true,
                upstreamUnoccluded: box.sunUnoccluded === true
              })
        });
      }
    }

    if (!input.revertSingleUnionGrid && punctual.length > 0) {
      for (const light of punctual) {
        const peakI = Math.max(light.colorIntensity[0], light.colorIntensity[1], light.colorIntensity[2]);
        if (!(peakI > 0)) {
          continue;
        }
        for (const box of casters) {
          const cx = 0.5 * (box.min[0] + box.max[0]);
          const cy = 0.5 * (box.min[1] + box.max[1]);
          const cz = 0.5 * (box.min[2] + box.max[2]);
          const dx = cx - light.position[0];
          const dy = cy - light.position[1];
          const dz = cz - light.position[2];
          const distCenter = Math.hypot(dx, dy, dz);
          const halfDiag =
            0.5 *
            Math.hypot(box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]);
          if (distCenter - halfDiag > light.range) {
            continue;
          }
          if (distCenter <= halfDiag + 0.04) {
            thresholdCulledEmitterCount++;
            continue;
          }
          const basis = buildLightBasis([dx / distCenter, dy / distCenter, dz / distCenter]);
          if (light.isSpot) {
            const spotLen = Math.max(
              Math.hypot(light.direction[0], light.direction[1], light.direction[2]),
              1e-6
            );
            const sx = light.direction[0] / spotLen;
            const sy = light.direction[1] / spotLen;
            const sz = light.direction[2] / spotLen;
            const cosCenter = basis.dir[0] * sx + basis.dir[1] * sy + basis.dir[2] * sz;
            const sinHalfSubtend = Math.min(0.98, halfDiag / Math.max(distCenter, 1e-3));
            const maxCosPossible = Math.cos(
              Math.max(0, Math.acos(Math.min(Math.max(cosCenter, -1), 1)) - Math.asin(sinHalfSubtend))
            );
            if (maxCosPossible < light.cosOuter) {
              continue;
            }
          }
          if (
            !disableDemandCulling &&
            (peakI <= 1e-3 || peakI / Math.max(distCenter * distCenter, 0.04) < 0.35)
          ) {
            thresholdCulledEmitterCount++;
            continue;
          }

          let tuMin = Infinity;
          let tuMax = -Infinity;
          let tvMin = Infinity;
          let tvMax = -Infinity;
          let validProj = true;
          for (let ix = 0; ix < 2; ix++) {
            const px = (ix === 0 ? box.min[0] : box.max[0]) - light.position[0];
            for (let iy = 0; iy < 2; iy++) {
              const py = (iy === 0 ? box.min[1] : box.max[1]) - light.position[1];
              for (let iz = 0; iz < 2; iz++) {
                const pz = (iz === 0 ? box.min[2] : box.max[2]) - light.position[2];
                const zProj = px * basis.dir[0] + py * basis.dir[1] + pz * basis.dir[2];
                if (zProj <= 0.03) {
                  validProj = false;
                  break;
                }
                const tu = (px * basis.u[0] + py * basis.u[1] + pz * basis.u[2]) / zProj;
                const tv = (px * basis.v[0] + py * basis.v[1] + pz * basis.v[2]) / zProj;
                if (tu < tuMin) tuMin = tu;
                if (tu > tuMax) tuMax = tu;
                if (tv < tvMin) tvMin = tv;
                if (tv > tvMax) tvMax = tv;
              }
            }
          }
          if (!validProj) {
            thresholdCulledEmitterCount++;
            continue;
          }
          if (emitters.length >= REFRACTIVE_CAUSTICS_MAX_EMITTERS) {
            capTruncatedEmitterCount++;
            continue;
          }
          const tanPad = 0.025;
          tuMin = Math.max(-2.5, tuMin - tanPad);
          tuMax = Math.min(2.5, tuMax + tanPad);
          tvMin = Math.max(-2.5, tvMin - tanPad);
          tvMax = Math.min(2.5, tvMax + tanPad);
          const tanSpanU = Math.max(tuMax - tuMin, 0.02);
          const tanSpanV = Math.max(tvMax - tvMin, 0.02);
          const boxPad = 0.015;
          emitters.push({
            origin: light.position,
            cellMeasure: (tanSpanU * tanSpanV) / (gridDim * gridDim),
            basisU: basis.u,
            spanU: tanSpanU,
            basisV: basis.v,
            spanV: tanSpanV,
            basisDir: basis.dir,
            maxTraceOrRangeM: Math.max(light.range, distCenter + halfDiag + 1.0),
            radiometry: light.colorIntensity,
            isPunctual: true,
            lightRadiusM: light.radius ?? 0,
            tanUMid: 0.5 * (tuMin + tuMax),
            tanVMid: 0.5 * (tvMin + tvMax),
            cosOuter: light.cosOuter,
            invCosRange: light.invCosRange,
            spotAxis: light.direction,
            isSpot: light.isSpot,
            boxMin: [box.min[0] - boxPad, box.min[1] - boxPad, box.min[2] - boxPad] as const,
            boxMax: [box.max[0] + boxPad, box.max[1] + boxPad, box.max[2] + boxPad] as const,
            singleConvex: box.singleConvex === true,
            upstreamUnoccluded: (() => {
              const blk = box.opaqueBlockers;
              if (!blk) return false;
              const hMinX = Math.min(light.position[0], box.min[0]) + 0.01;
              const hMaxX = Math.max(light.position[0], box.max[0]) - 0.01;
              const hMinY = Math.min(light.position[1], box.min[1] + 0.02);
              const hMaxY = Math.max(light.position[1], box.max[1]) - 0.01;
              const hMinZ = Math.min(light.position[2], box.min[2]) + 0.01;
              const hMaxZ = Math.max(light.position[2], box.max[2]) - 0.01;
              for (let bi = 0; bi < blk.length; bi++) {
                const ob = blk[bi]!;
                if (
                  ob[3] >= hMinX && ob[0] <= hMaxX &&
                  ob[4] >= hMinY && ob[1] <= hMaxY &&
                  ob[5] >= hMinZ && ob[2] <= hMaxZ
                ) {
                  return false;
                }
              }
              return true;
            })()
          });
        }
      }
    }

    // Size per-emitter photon grid after final emitter count is known so multi-caster + punctual scenes
    // keep constant total photon work (~32k-65k photons, 100% energy-conserving via cellMeasure scaling)
    // and stay within a tight <= 0.45 ms photon budget while 1-2 casters keep sharp 128x128 focus.
    const finalGridDim = Math.max(
      48,
      (input.gridDim ??
        (emitters.length <= 2 ? 128 : emitters.length <= 4 ? 96 : emitters.length <= 8 ? 80 : 64)) >>>
        0
    );
    if (finalGridDim !== gridDim) {
      const scale = (gridDim * gridDim) / (finalGridDim * finalGridDim);
      for (let i = 0; i < emitters.length; i++) {
        emitters[i] = { ...emitters[i]!, cellMeasure: emitters[i]!.cellMeasure * scale };
      }
    }

    const cullingCounts = {
      totalCasterCount,
      rangeCulledCasterCount,
      thresholdCulledEmitterCount,
      capTruncatedEmitterCount
    };
    const anyHeuristicDrop =
      culledIlluminatedCasterCount > 0 ||
      thresholdCulledEmitterCount > 0 ||
      capTruncatedEmitterCount > 0;

    if (emitters.length === 0) {
      if (anyHeuristicDrop) {
        return finish(
          false,
          "demand-culled",
          "provisional-approx",
          casters.length,
          0,
          "positive-support caustic emitters culled by irradiance or projection heuristic",
          cullingCounts
        );
      }
      return finish(
        false,
        "known-zero",
        "known-zero",
        casters.length,
        0,
        "no illuminated caster-emitter pairs within physical support",
        cullingCounts
      );
    }

    const g1 = input.shadowQuery.encodeInlineCore8ShadowGroup(
      input.command,
      pipelineState.splatG1Layout,
      { smoothNormals: true }
    );
    if (g1 === null) {
      return finish(
        false,
        "pending-dependency",
        "pending",
        casters.length,
        emitters.length,
        "inline Core8 shadow bind group unavailable for caustics",
        cullingCounts
      );
    }

    const { accumBuf, tileWordsBuf, indirectBuf, activeTilesView, paramsBuf, fallbackRt2Tex } =
      this.ensureResources(input.width, input.height);
    const hasNormalRt2 = input.deferredRt2 != null && !input.revertSingleUnionGrid;
    const packed = packRefractiveCausticsParams(
      {
        viewProjection: input.viewProjection,
        inverseViewProjection: input.inverseViewProjection,
        cameraPosition: input.cameraPosition,
        preExposure: input.preExposure,
        width: input.width,
        height: input.height,
        gridDim: finalGridDim,
        flags: hasNormalRt2 ? 1 : 0,
        emitters
      },
      this.paramsData
    );
    input.command.writeBuffer(paramsBuf, 0, packed, 0, REFRACTIVE_CAUSTICS_PARAMS_BYTES);
    input.command.writeBuffer(indirectBuf, 0, CAUSTIC_INDIRECT_INIT.buffer, 0, CAUSTIC_INDIRECT_BYTES);

    input.command.gpu_encoder.clearBuffer(accumBuf, 0, this.accumBytes);
    input.command.gpu_encoder.clearBuffer(tileWordsBuf, 0, this.tileWordsBytes);
    input.command.gpu_encoder.copyTextureToTexture(
      { texture: input.hdrIn },
      { texture: input.hdrOut },
      [input.width, input.height, 1]
    );

    const sceneDepthView = input.sceneDepth.createView({ aspect: "depth-only" });
    const coverage = input.coverageMaterials ?? null;
    const hasMask = input.hasMaskedMaterials === true || coverage !== null;
    if (!hasMask) {
      this.retireAlphaContinuation();
    }
    const geometry = input.shadowQuery.geometryAttributeResources;
    const totalPhotons = finalGridDim * finalGridDim * emitters.length;
    const alphaOwner =
      coverage !== null && coverage.materials.hasCoverage && geometry !== null
        ? this.ensureAlphaContinuation(totalPhotons, coverage.materials.capacity, geometry.bankCount, withWpo, partial)
        : null;
    let alphaResult = null;
    if (alphaOwner !== null && coverage !== null) {
      const feedback = coverage.acquireVtQueryFeedback(input.command);
      alphaResult = alphaOwner.encodeFrame(input.command, input.shadowQuery, coverage.materials, {
        paramsBuf,
        sceneDepthView,
        accumBuf,
        tileWordsBuf,
        indirectBuf,
        activeTilesView,
        gridDim: finalGridDim,
        emitterCount: emitters.length,
        waves: GI_MAX_MASK_CONTINUATION_STEPS,
        shadow: { smoothNormals: true },
        feedback,
        beginPass: (label) => beginNativeComputePass(input.command.gpu_encoder, 384, { label })
      });
    }
    if (hasMask && alphaResult === null) {
      return finish(
        false,
        "pending-dependency",
        "pending",
        casters.length,
        emitters.length,
        "masked alpha continuation pending for caustics",
        cullingCounts
      );
    }
    if (alphaResult !== null) {
      this.alphaTelemetry = {
        active: true,
        maxPhotons: alphaOwner!.maxPhotons,
        sliceCapacity: alphaOwner!.sliceCapacity,
        encodedSlices: alphaResult.encodedSlices,
        wavesPerSlice: alphaResult.wavesPerSlice,
        scratchBytes: alphaResult.scratchBytes
      };
    } else {
      this.alphaTelemetry = {
        active: false,
        maxPhotons: this.alphaContinuation?.maxPhotons ?? 0,
        sliceCapacity: this.alphaContinuation?.sliceCapacity ?? 0,
        encodedSlices: 0,
        wavesPerSlice: 0,
        scratchBytes: this.alphaContinuation?.byteLength ?? 0
      };
      const splatG0 = this.bindGroups.create(this.device, {
        layout: pipelineState.splatG0Layout,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: sceneDepthView },
          { binding: 2, resource: { buffer: accumBuf } },
          { binding: 3, resource: { buffer: tileWordsBuf } },
          { binding: 4, resource: { buffer: indirectBuf } },
          { binding: 5, resource: activeTilesView }
        ]
      });
      const splatPass = beginNativeComputePass(input.command.gpu_encoder, 384, {
        label: "Caustics/RefractivePhotonSplat"
      });
      splatPass.setPipeline(pipelineState.splatPipeline);
      splatPass.setBindGroup(0, splatG0);
      splatPass.setBindGroup(1, g1);
      splatPass.dispatchWorkgroups(Math.ceil(finalGridDim / 8), Math.ceil(finalGridDim / 4), emitters.length);
      splatPass.end();
    }

    const rt2Tex = input.deferredRt2 ?? fallbackRt2Tex;
    const resolveG0 = this.bindGroups.create(this.device, {
      layout: pipelineState.resolveLayout,
      entries: [
        { binding: 0, resource: { buffer: paramsBuf } },
        { binding: 1, resource: input.deferredRt0.createView() },
        { binding: 2, resource: rt2Tex.createView() },
        { binding: 3, resource: sceneDepthView },
        { binding: 4, resource: { buffer: accumBuf } },
        { binding: 5, resource: input.hdrIn.createView() },
        { binding: 6, resource: input.hdrOut.createView() },
        { binding: 7, resource: activeTilesView }
      ]
    });
    const resolvePass = beginNativeComputePass(input.command.gpu_encoder, 385, {
      label: "Caustics/BilateralResolve"
    });
    resolvePass.setPipeline(pipelineState.resolvePipeline);
    resolvePass.setBindGroup(0, resolveG0);
    resolvePass.dispatchWorkgroupsIndirect(indirectBuf, 0);
    resolvePass.end();

    const pendingRecord = Object.freeze({
      buffer: indirectBuf,
      byteOffset: 12,
      commandId: commandId ?? -1
    });
    this.lastPendingBufferValue = pendingRecord;
    (
      input.command as {
        readonly onAborted?: { addOne(cb: () => void): void };
      }
    ).onAborted?.addOne(() => {
      if (this.lastPendingBufferValue === pendingRecord) {
        this.lastPendingBufferValue = null;
      }
    });

    if (anyHeuristicDrop) {
      return finish(
        true,
        "encoded-culled",
        "provisional-approx",
        casters.length,
        emitters.length,
        "subset of physically illuminated caustic casters or emitters culled by demand budget",
        cullingCounts
      );
    }
    return finish(
      true,
      "encoded",
      "pending",
      casters.length,
      emitters.length,
      "caustics GPU pending counter unread",
      cullingCounts
    );
  }

  destroy(): void {
    this.destroyed = true;
    this.releaseResources(true);
    this.pipelineStates.clear();
    this.pipelineReady.clear();
    this.bindGroups.clear();
  }
}

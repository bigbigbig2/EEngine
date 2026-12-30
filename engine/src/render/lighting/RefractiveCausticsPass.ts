import { FOG_UNIFORM_BYTES } from "../../shaders/atmosphere/height_fog.js";
import { PHYSICAL_ATMOSPHERE_UNIFORM_BYTES } from "../environment/PhysicalEnvironmentState.js";
import type { FogFrame } from "../environment/FogView.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import { CAUSTIC_WORLD_EVENT_BYTES, CAUSTIC_WORLD_HEADER_BYTES } from "../../shaders/lighting/caustic_world_product.js";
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
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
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
  CAUSTICS_SCREEN_EVENT_SPLAT_WGSL,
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
  readonly sourceIdentity?:readonly[number,number,number,number];
  /** True when no opaque shadow-casting AABB intersects the solar extrusion above this caster. */
  readonly sunUnoccluded?: boolean;
  /** Optional nearby opaque shadow-caster AABBs for exact O(1) punctual light occlusion pre-check. */
  readonly opaqueBlockers?: readonly (readonly [number, number, number, number, number, number])[];
}

export interface CausticRectLightInput {
  readonly position:readonly [number,number,number];
  readonly direction:readonly [number,number,number];
  readonly rightHalf:readonly [number,number,number];
  readonly upHalf:readonly [number,number,number];
  readonly radiance:readonly [number,number,number];
  readonly range:number;
  readonly twoSided:boolean;
  readonly smoothM2:number;
  readonly authoredDirectional:boolean;
  readonly sourceId?:number;readonly sourceGeneration?:number;
}

export type CausticPunctualLightInput=SolidGlassPunctualLightInput&Readonly<{sourceId?:number;sourceGeneration?:number}>;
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
  readonly punctualLights?: readonly CausticPunctualLightInput[];
  readonly rectLights?:readonly CausticRectLightInput[];
  readonly preExposure: number;
  readonly casterBounds?: RefractiveCasterWorldBounds | null;
  readonly casters?: readonly RefractiveCasterWorldBounds[];
  readonly deferredRt0?: GPUTexture;
  readonly deferredRt2?: GPUTexture | null;
  readonly sceneDepth: GPUTexture;
  readonly hdrIn?: GPUTexture;
  readonly hdrOut?: GPUTexture;
  readonly deferResolve?:boolean;
  readonly worldSourceLease?:number;
  readonly worldPhotonBudgetBytes?:number;
  readonly sunTanRadius?:number;
  readonly sourceFog?:FogFrame|null;
  readonly sourceAir?:PhysicalEnvironmentView|null;
  readonly sourceClouds?:boolean;
  readonly receiverFrameIndex?:number;
  readonly sunSourceRevision?:number;readonly unsupportedWorldCasterCount?:number;
  readonly shadowQuery: GiSceneQuery;
  readonly coverageMaterials?: ActiveCoverageMaterials | null;
  readonly hasMaskedMaterials?: boolean;
  readonly gridDim?: number;
  readonly revertSingleUnionGrid?: boolean;
  readonly disableDemandCulling?: boolean;
  readonly preCulledCasterCount?: number;
  readonly preCulledEmitterCount?: number;
  readonly staticCacheKey?: string;
}

export interface CausticWorldPhotonProduct {
 readonly events:GPUBuffer;readonly args:GPUBuffer;readonly eventsOffsetBytes:number;
 readonly capacity:number;readonly commandId:number;readonly leaseSerial:number;
 readonly supports:GPUBuffer;readonly supportOffsetBytes:number;readonly supportCount:number;
 readonly hasSingularSource:boolean;
}
interface CausticsPipelines {
  readonly splatG0Layout: GPUBindGroupLayout;
  readonly splatG1Layout: GPUBindGroupLayout;
  readonly resolveLayout: GPUBindGroupLayout;
  readonly splatPipeline: GPUComputePipeline;
  readonly resolvePipeline: GPUComputePipeline;
  readonly screenEventPipeline: GPUComputePipeline | null;
  readonly screenEventLayout: GPUBindGroupLayout;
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
    sourceIdentity?: readonly [number, number, number, number];
    opaqueBlockers?: readonly (readonly [number, number, number, number, number, number])[];
  }> = [];
  for (const c of rawCasters) {
    if (c.min[0] <= c.max[0] && c.min[1] <= c.max[1] && c.min[2] <= c.max[2]) {
      valid.push({
        min: [c.min[0], c.min[1], c.min[2]],
        max: [c.max[0], c.max[1], c.max[2]],
        singleConvex: c.singleConvex === true,
        sunUnoccluded: c.sunUnoccluded === true,
        ...(c.sourceIdentity !== undefined ? { sourceIdentity: c.sourceIdentity } : {}),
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
          delete a.sourceIdentity;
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
  private zeroClosurePool:GPUBuffer|null=null;
  private zeroFog:GPUBuffer|null=null;
  private zeroAir:GPUBuffer|null=null;
  private zeroAirTexture:GPUTexture|null=null;
  private zeroAirSampler:GPUSampler|null=null;
  private worldArena:GPUBuffer|null=null;
  private worldArenaCapacity=0;private worldSupportSlots=0;private worldSupportCount=0;
  private worldProduct:CausticWorldPhotonProduct|null=null;
  private currentResolve:{command:GPUCommandContext;pipeline:CausticsPipelines;result:RefractiveCausticsEncodeResult}|null=null;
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
  private lastStaticPhotonKey: string | null = null;
  private staticPhotonAccumCount = 0;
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

  currentWorldPhotonProduct(command:GPUCommandContext):CausticWorldPhotonProduct|null{
    return this.worldProduct?.commandId===command.id?this.worldProduct:null;
  }
  private mediumBindings(input: RefractiveCausticsEncodeInput): readonly GPUBindGroupEntry[] {
    if (!input.sourceFog && !this.zeroFog) {
      this.zeroFog = this.device.createBuffer({
        label: "caustic actual no-gas profile",
        size: FOG_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM
      });
      this.track(this.zeroFog, "buffer", FOG_UNIFORM_BYTES, this.zeroFog.label);
    }
    if (!input.sourceAir && !this.zeroAir) {
      this.zeroAir = this.device.createBuffer({
        label: "caustic no-Air binding",
        size: PHYSICAL_ATMOSPHERE_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM
      });
      this.track(this.zeroAir, "buffer", PHYSICAL_ATMOSPHERE_UNIFORM_BYTES, this.zeroAir.label);
      this.zeroAirTexture = this.device.createTexture({
        label: "caustic no-Air unused LUT",
        size: [1, 1],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      this.track(this.zeroAirTexture, "texture", 4, this.zeroAirTexture.label);
      this.zeroAirSampler =
        this.device.createSampler?.({ minFilter: "linear", magFilter: "linear" }) ??
        ({} as GPUSampler);
    }
    return [
      { binding: 7, resource: { buffer: input.sourceFog?.parametersBuffer ?? this.zeroFog! } },
      { binding: 8, resource: { buffer: input.sourceAir?.parameters ?? this.zeroAir! } },
      {
        binding: 9,
        resource: input.sourceAir?.luts.views.transmittance ?? createNativeTextureView(this.zeroAirTexture!)
      },
      { binding: 10, resource: input.sourceAir?.luts.sampler ?? this.zeroAirSampler! }
    ];
  }
  private ensureWorldArena(command:GPUCommandContext,emitters:readonly RefractiveCausticEmitterGpuJob[],gridDim:number,lease:number,budget:number,omitted:number):GPUBuffer{
    const jobCount=lease>0?emitters.length:0;
    const slots=Math.ceil(jobCount/8)*8;
    const supportBytes=slots*CAUSTIC_WORLD_EVENT_BYTES;
    const base=CAUSTIC_WORLD_HEADER_BYTES+supportBytes;
    const physical=Math.min(this.device.limits.maxBufferSize??Infinity,this.device.limits.maxStorageBufferBindingSize??Infinity);
    const maximum=gridDim*gridDim*jobCount;
    const oldCapacity=this.worldArena?Math.max(0,Math.floor((this.worldArena.size-base)/CAUSTIC_WORLD_EVENT_BYTES)):0;
    const admittedBudget=Math.min(physical,Math.max(0,budget));
    const target=Math.max(0,Math.min(maximum,Math.floor((admittedBudget-base)/CAUSTIC_WORLD_EVENT_BYTES)));
    const canSupport=base+CAUSTIC_WORLD_EVENT_BYTES<=physical&&(admittedBudget>=base+CAUSTIC_WORLD_EVENT_BYTES||!!this.worldArena&&this.worldArena.size>=base+CAUSTIC_WORLD_EVENT_BYTES);
    this.worldSupportSlots=canSupport?slots:0;this.worldSupportCount=canSupport?jobCount:0;
    const capacity=canSupport?Math.min(maximum,Math.max(target,oldCapacity)):0;
    const bytes=CAUSTIC_WORLD_HEADER_BYTES+this.worldSupportSlots*CAUSTIC_WORLD_EVENT_BYTES+Math.max(1,capacity)*CAUSTIC_WORLD_EVENT_BYTES;
    if(!this.worldArena||this.worldArena.size<bytes||(!lease&&this.worldArena.size>bytes)){
      this.releaseTracked(this.worldArena);
      this.worldArena=this.device.createBuffer({label:"current world caustic photon events and support",size:bytes,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.INDIRECT|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});
      this.track(this.worldArena,"buffer",bytes,this.worldArena.label);
    }
    this.worldArenaCapacity = capacity;
    if (lease > 0) {
      const header = new Uint32Array(64);
      header[0] = 1;
      header[1] = 1;
      header[2] = 1;
      header[4] = capacity;
      header[8] = this.worldSupportSlots;
      header[9] = this.worldSupportCount;
      header[10] = omitted + (this.worldSupportCount === 0 ? jobCount : 0);
      command.writeBuffer(this.worldArena, 0, header.buffer, 0, CAUSTIC_WORLD_HEADER_BYTES);
    }
    if(this.worldSupportCount>0){
      const support=new ArrayBuffer(supportBytes),u=new Uint32Array(support),f=new Float32Array(support);
      for(let i=0;i<jobCount;i++){
        const job=emitters[i]!,n=i*24,src=job.sourceIdentity??[0xffffffff,0,0xffffffff,0],caster=job.casterIdentity??[0xffffffff,0xffffffff,0xffffffff,0xffffffff];
        f.set(job.boxMin??[0,0,0],n);u[n+3]=Number(caster[0]!==0xffffffff)|(Number(src[2]!==0xffffffff)<<1)|((src[3]!&1)<<2);
        f.set(job.boxMax??[0,0,0],n+4);u[n+7]=src[2]!;
        f.set(job.origin,n+8);f[n+11]=job.cellMeasure;
        f.set(job.radiometry,n+12);u[n+15]=gridDim*gridDim;
        u.set(caster,n+16);u[n+20]=src[0]!;u[n+21]=src[1]!;
      }
      command.writeBuffer(this.worldArena,CAUSTIC_WORLD_HEADER_BYTES,support,0,support.byteLength);
    }
    return this.worldArena;
  }
  get allocatedBytes(): number {
    return (
      (this.accumBuf !== null ? this.accumBytes : 0) +
      (this.tileWordsBuf !== null ? this.tileWordsBytes : 0) +
      (this.indirectBuf !== null ? CAUSTIC_INDIRECT_BYTES : 0) +
      (this.activeTilesTex !== null ? CAUSTIC_ACTIVE_TILES_BYTES : 0) +
      (this.paramsBuf !== null ? REFRACTIVE_CAUSTICS_PARAMS_BYTES : 0) +
      (this.fallbackRt2Tex !== null ? 8 : 0) +
      (this.alphaContinuation?.byteLength ?? 0)+(this.worldArena?.size??0)+(this.zeroFog?.size??0)+(this.zeroAir?.size??0)+(this.zeroAirTexture?4:0)+(this.zeroClosurePool?.size??0)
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
    partial = false,physicalWorld=false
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
      this.alphaContinuation.withWpo === withWpo && this.alphaContinuation.partial === partial && this.alphaContinuation.physicalWorld===physicalWorld &&
      this.alphaContinuation.waveCapacity >= waves
    ) {
      return this.alphaContinuation;
    }
    const key = `${maxPhotons}/${sliceCapacity}/${waves}/${bankCount}/${withWpo}/${partial}/${physicalWorld}`;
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
      this.accounting, withWpo, partial,physicalWorld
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
    this.lastStaticPhotonKey = null;
    this.staticPhotonAccumCount = 0;
    this.retireAlphaContinuation();
    this.releaseTracked(this.zeroClosurePool,immediate);this.zeroClosurePool=null;
    this.releaseTracked(this.zeroFog,immediate);this.releaseTracked(this.zeroAir,immediate);this.releaseTracked(this.zeroAirTexture,immediate);this.zeroFog=null;this.zeroAir=null;this.zeroAirTexture=null;this.zeroAirSampler=null;
    this.releaseTracked(this.worldArena,immediate);this.worldArena=null;this.worldArenaCapacity=0;this.worldSupportSlots=0;this.worldSupportCount=0;this.worldProduct=null;this.currentResolve=null;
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
    this.paramsBytes = 0;
    this.fallbackRt2Tex = null;
    this.lastPendingBufferValue = null;
    this.bindGroups.clear();
  }

  private paramsBytes = 0;

  private ensureResources(width: number, height: number, paramChunks = 1): {
    readonly accumBuf: GPUBuffer;
    readonly tileWordsBuf: GPUBuffer;
    readonly indirectBuf: GPUBuffer;
    readonly activeTilesView: GPUTextureView;
    readonly paramsBuf: GPUBuffer;
    readonly paramStride: number;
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
    const uniformAlign = Math.max(256, this.device.limits?.minUniformBufferOffsetAlignment ?? 256);
    const paramStride = Math.ceil(REFRACTIVE_CAUSTICS_PARAMS_BYTES / uniformAlign) * uniformAlign;
    const neededParamsBytes = Math.max(1, paramChunks) * paramStride;
    if (this.paramsBuf === null || this.paramsBytes < neededParamsBytes) {
      this.releaseTracked(this.paramsBuf, false);
      this.paramsBuf = this.device.createBuffer({
        label: "RefractiveCaustics/params",
        size: neededParamsBytes,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.paramsBytes = neededParamsBytes;
      this.track(this.paramsBuf, "buffer", neededParamsBytes, this.paramsBuf.label);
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
      paramStride,
      fallbackRt2Tex: this.fallbackRt2Tex
    };
  }

  prepare(priority = PipelineCompilationPriority.Normal, withWpo = false, partial = false, physicalWorld = false): Promise<void> {
    if (this.destroyed || this.device.limits.maxStorageBuffersPerShaderStage < 8) {
      return Promise.resolve();
    }
    const key = physicalWorld ? `${withWpo}/${partial}/true` : `${withWpo}/${partial}`;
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
        { binding: 5, visibility: COMPUTE, storageTexture: { format: "r32uint", access: "write-only" } },
        { binding:6,visibility:COMPUTE,buffer:{type:"storage"} },
        {binding:7,visibility:COMPUTE,buffer:{type:"uniform"}},
        {binding:8,visibility:COMPUTE,buffer:{type:"uniform"}},
        {binding:9,visibility:COMPUTE,texture:{sampleType:"float"}},
        {binding:10,visibility:COMPUTE,sampler:{type:"filtering"}}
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
    const screenEventLayout=this.device.createBindGroupLayout({label:"caustics current world endpoint screen splat",entries:[
      {binding:0,visibility:COMPUTE,buffer:{type:"uniform"}},
      {binding:1,visibility:COMPUTE,texture:{sampleType:"depth"}},
      {binding:2,visibility:COMPUTE,buffer:{type:"storage"}},
      {binding:3,visibility:COMPUTE,buffer:{type:"storage"}},
      {binding:4,visibility:COMPUTE,buffer:{type:"storage"}},
      {binding:5,visibility:COMPUTE,storageTexture:{format:"r32uint",access:"write-only"}},
      {binding:6,visibility:COMPUTE,buffer:{type:"read-only-storage"}},
      {binding:7,visibility:COMPUTE,texture:{sampleType:"unfilterable-float"}},
      {binding:8,visibility:COMPUTE,texture:{sampleType:"unfilterable-float"}},
      {binding:9,visibility:COMPUTE,texture:{sampleType:"uint"}},
      {binding:10,visibility:COMPUTE,texture:{sampleType:"uint"}},
      {binding:11,visibility:COMPUTE,buffer:{type:"read-only-storage"}},
      {binding:12,visibility:COMPUTE,buffer:{type:"read-only-storage"}},
      {binding:13,visibility:COMPUTE,buffer:{type:"read-only-storage"}}
    ]});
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
        { binding: 7, visibility: COMPUTE, texture: { sampleType: "uint" } },
        {binding:8,visibility:COMPUTE,texture:{sampleType:"uint"}}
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
          compute: { module: splatMod, entryPoint: "main",constants:{caustic_world_primary:Number(physicalWorld)} }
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
    const screenEventPromise: Promise<GPUComputePipeline | null> = physicalWorld
      ? queue.runTracked(
          () =>
            this.device.createComputePipelineAsync({
              label: "Caustics/CurrentWorldEventsScreenSplat",
              layout: this.device.createPipelineLayout({ bindGroupLayouts: [screenEventLayout] }),
              compute: {
                module: this.device.createShaderModule({ code: CAUSTICS_SCREEN_EVENT_SPLAT_WGSL }),
                entryPoint: "main"
              }
            }),
          {
            label: "Caustics/CurrentWorldEventsScreenSplat",
            caller: "RefractiveCausticsPass",
            phase: "glass-caustics",
            priority
          }
        ).promise
      : Promise.resolve(null);
    const ready = Promise.all([splatTracked.promise, resolveTracked.promise, screenEventPromise])
      .then(([splatPipeline, resolvePipeline, screenEventPipeline]) => {
        this.pipelineStates.set(key, {
          splatG0Layout,
          splatG1Layout,
          resolveLayout,
          splatPipeline,
          resolvePipeline,
          screenEventPipeline,
          screenEventLayout
        });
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
      !hasPendingFailure && cur.encoded && cur.outcome === "encoded"&&this.worldProduct?.commandId!==commandId;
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
    this.lastPendingBufferValue = null;this.worldProduct=null;this.currentResolve=null;
    const rawCommandId = (input.command as { readonly id?: number }).id;
    const commandId = Number.isSafeInteger(rawCommandId) ? rawCommandId! : null;
    const preCulledCasters = Math.max(0, input.preCulledCasterCount ?? 0);
    const preCulledEmitters = Math.max(0, input.preCulledEmitterCount ?? 0);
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

    if (this.destroyed || this.device.limits.maxStorageBuffersPerShaderStage < 8) {
      return finish(
        false,
        "unsupported-capability",
        "unsupported",
        0,
        0,
        this.destroyed
          ? "caustics pass destroyed"
          : "device maxStorageBuffersPerShaderStage < 8 required for refractive caustics"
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
    const physicalWorld = input.deferResolve === true && (input.worldSourceLease ?? 0) > 0;
    const pipelineKey = physicalWorld ? `${withWpo}/${partial}/true` : `${withWpo}/${partial}`;
    const pipelineState = this.pipelineStates.get(pipelineKey);
    if (pipelineState === undefined) {
      void this.prepare(PipelineCompilationPriority.Material, withWpo, partial,physicalWorld).catch(() => undefined);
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
    const mergedCasters = input.deferResolve?rawCasters:input.revertSingleUnionGrid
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
    const hasSun = sunPhysicallyPositive;
    const punctual = input.punctualLights ?? [];
    const rects=input.rectLights??[];
    const hasPositiveRect=rects.some(r=>Math.max(...r.radiance)>0);
    const hasPositivePunctual = punctual.some(
      (light) => Math.max(light.colorIntensity[0], light.colorIntensity[1], light.colorIntensity[2]) > 0
    );
    // Camera distance is not a support condition for refracted light. Keep
    // all admitted caster bounds; only actual source support may reject jobs.
    const casters = mergedCasters;
    const culledIlluminatedCasterCount=preCulledCasters;
    const rangeCulledCasterCount=preCulledCasters;
    let thresholdCulledEmitterCount=preCulledEmitters;
    let capTruncatedEmitterCount=0;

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
          "pending-dependency",
          "pending",
          0,
          0,
          "upstream caustic support omitted; complete source enumeration required",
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

    if (!sunPhysicallyPositive && !hasPositivePunctual && !hasPositiveRect && preCulledEmitters === 0) {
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
      (casters.length <= 2 ? 96 : casters.length <= 4 ? 64 : 48);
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
        const pad=input.deferResolve?Math.max(.03,(zMax-zMin+.1)*(input.sunTanRadius??.00465)):.03;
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
          origin,sourceIdentity:[0xffffffff,input.sunSourceRevision??0,0,1],casterIdentity:box.sourceIdentity,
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
          if (!Number.isFinite(light.range) || light.range < 0) {
            thresholdCulledEmitterCount++;
            continue;
          }
          if (light.range > 0 && light.range < 1e18) {
            const minDx = Math.max(0, box.min[0] - light.position[0], light.position[0] - box.max[0]);
            const minDy = Math.max(0, box.min[1] - light.position[1], light.position[1] - box.max[1]);
            const minDz = Math.max(0, box.min[2] - light.position[2], light.position[2] - box.max[2]);
            if (Math.hypot(minDx, minDy, minDz) >= light.range) {
              continue;
            }
          }
          const authoredRadius=Math.max(0,light.radius??0);
          // The present tangent-plane photon producer samples a pinhole.
          // Authored finite spheres require their real emission support;
          // Smooth with a true delta point uses the sampled-distance law.
          if(authoredRadius>0){
            thresholdCulledEmitterCount++;
            continue;
          }
          if (distCenter <= 1e-6) {
            thresholdCulledEmitterCount++;
            continue;
          }
          const basis = buildLightBasis([dx / distCenter, dy / distCenter, dz / distCenter]);
          if (light.isSpot && distCenter > halfDiag) {
            const spotLen = Math.max(
              Math.hypot(light.direction[0], light.direction[1], light.direction[2]),
              1e-6
            );
            const sx = light.direction[0] / spotLen;
            const sy = light.direction[1] / spotLen;
            const sz = light.direction[2] / spotLen;
            const cosCenter = basis.dir[0] * sx + basis.dir[1] * sy + basis.dir[2] * sz;
            const sinHalfSubtend = Math.min(1.0, halfDiag / distCenter);
            const maxCosPossible = Math.cos(
              Math.max(0, Math.acos(Math.min(Math.max(cosCenter, -1), 1)) - Math.asin(sinHalfSubtend))
            );
            if (maxCosPossible < light.cosOuter) {
              continue;
            }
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
          const tanPad = 0.025;
          tuMin -= tanPad;
          tuMax += tanPad;
          tvMin -= tanPad;
          tvMax += tanPad;
          const tanSpanU = Math.max(tuMax - tuMin, 0.02);
          const tanSpanV = Math.max(tvMax - tvMin, 0.02);
          const boxPad = 0.015;
          emitters.push({
            sourceIdentity:[light.sourceId??0xffffffff,light.sourceGeneration??0,light.isSpot?2:1,Number(light.sourceId!==undefined)],casterIdentity:box.sourceIdentity,
            origin: light.position,
            cellMeasure: (tanSpanU * tanSpanV) / (gridDim * gridDim),
            basisU: basis.u,
            spanU: tanSpanU,
            basisV: basis.v,
            spanV: tanSpanV,
            basisDir: basis.dir,
            maxTraceOrRangeM: distCenter+halfDiag+0.1,
            sourceRangeM:light.range,rectSmoothM2:light.smoothM2??0,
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
            // A partial list of blocker boxes (and its shrunken segment)
            // cannot certify the complete current visibility domain.
            upstreamUnoccluded: false
          });
        }
      }
    }

    // Uniform Lambertian area emission, using real packed Le and actual
    // transformed half axes. A fixed conservative tangent cone encloses every
    // caster-corner / source-corner difference. No camera or strength gate.
    for(const light of rects){
      if(!(Math.max(...light.radiance)>0))continue;
      const rr=light.rightHalf,uu=light.upHalf,n=light.direction,o=light.position;
      const area=4*Math.hypot(rr[1]*uu[2]-rr[2]*uu[1],rr[2]*uu[0]-rr[0]*uu[2],rr[0]*uu[1]-rr[1]*uu[0]);
      if(!Number.isFinite(area)||!(area>0)||!Number.isFinite(light.range)||!(Math.hypot(...n)>0)){
        thresholdCulledEmitterCount++;continue;
      }
      const sourceCorners: [number,number,number][]=[];
      let srcMinX = Infinity, srcMinY = Infinity, srcMinZ = Infinity;
      let srcMaxX = -Infinity, srcMaxY = -Infinity, srcMaxZ = -Infinity;
      for(const a of [-1,1])for(const b of [-1,1]){
        const px = o[0]+a*rr[0]+b*uu[0];
        const py = o[1]+a*rr[1]+b*uu[1];
        const pz = o[2]+a*rr[2]+b*uu[2];
        sourceCorners.push([px,py,pz]);
        if (px < srcMinX) srcMinX = px; if (px > srcMaxX) srcMaxX = px;
        if (py < srcMinY) srcMinY = py; if (py > srcMaxY) srcMaxY = py;
        if (pz < srcMinZ) srcMinZ = pz; if (pz > srcMaxZ) srcMaxZ = pz;
      }
      for(const box of casters){
        if (light.range > 0 && light.range < 1e18) {
          const minDx = Math.max(0, box.min[0] - srcMaxX, srcMinX - box.max[0]);
          const minDy = Math.max(0, box.min[1] - srcMaxY, srcMinY - box.max[1]);
          const minDz = Math.max(0, box.min[2] - srcMaxZ, srcMinZ - box.max[2]);
          if (Math.hypot(minDx, minDy, minDz) >= light.range) {
            continue;
          }
        }
        const center: [number,number,number]=[(box.min[0]+box.max[0])*0.5,(box.min[1]+box.max[1])*0.5,(box.min[2]+box.max[2])*0.5];
        const boxCorners: [number,number,number][]=[];
        for(let i=0;i<8;i++)boxCorners.push([i&1?box.max[0]:box.min[0],i&2?box.max[1]:box.min[1],i&4?box.max[2]:box.min[2]]);
        const ndotMax=Math.max(...boxCorners.map(p=>(p[0]-o[0])*n[0]+(p[1]-o[1])*n[1]+(p[2]-o[2])*n[2]));
        if(!light.twoSided&&ndotMax<=0)continue;
        if(light.authoredDirectional){thresholdCulledEmitterCount++;continue;}
        const axis:[number,number,number]=[center[0]-o[0],center[1]-o[1],center[2]-o[2]];
        if(Math.hypot(...axis)<=1e-6){thresholdCulledEmitterCount++;continue;}
        const basis=buildLightBasis(axis);
        let uMin=Infinity,uMax=-Infinity,vMin=Infinity,vMax=-Infinity,reach=0,valid=true;
        for(const a of sourceCorners)for(const b of boxCorners){
          const x=b[0]-a[0],y=b[1]-a[1],z=b[2]-a[2];
          reach=Math.max(reach,Math.hypot(x,y,z));
          const depth=x*basis.dir[0]+y*basis.dir[1]+z*basis.dir[2];
          if(!(depth>0.03)){valid=false;continue;}
          const u=(x*basis.u[0]+y*basis.u[1]+z*basis.u[2])/depth;
          const v=(x*basis.v[0]+y*basis.v[1]+z*basis.v[2])/depth;
          uMin=Math.min(uMin,u);uMax=Math.max(uMax,u);vMin=Math.min(vMin,v);vMax=Math.max(vMax,v);
        }
        if(!Number.isFinite(reach)||!(reach>0)){thresholdCulledEmitterCount++;continue;}
        const sourceBoxDisjoint=[0,1,2].some(k=>Math.max(...sourceCorners.map(p=>p[k]!))<box.min[k]!||Math.min(...sourceCorners.map(p=>p[k]!))>box.max[k]!);
        // Pole crossing outside the actual caster bound has a full uniform
        // hemisphere/sphere fallback. A possible emitter inside the medium
        // needs initial-medium identity, not an invented vacuum.
        if(!valid&&!sourceBoxDisjoint){thresholdCulledEmitterCount++;continue;}
        const global=!valid;
        const pad=0.025;uMin-=pad;uMax+=pad;vMin-=pad;vMax+=pad;
        const spanU=global?1:Math.max(uMax-uMin,0.02),spanV=global?1:Math.max(vMax-vMin,0.02),boxPad=0.015;
        const angularMeasure=global?Math.PI*(light.twoSided?4:2):spanU*spanV;
        emitters.push({origin:o,sourceIdentity:[light.sourceId??0xffffffff,light.sourceGeneration??0,3,Number(light.sourceId!==undefined)],casterIdentity:box.sourceIdentity,cellMeasure:angularMeasure/(gridDim*gridDim),basisU:basis.u,spanU,basisV:basis.v,spanV,basisDir:basis.dir,
          maxTraceOrRangeM:reach+0.1,radiometry:light.radiance,isPunctual:true,tanUMid:global?0:(uMin+uMax)*0.5,tanVMid:global?0:(vMin+vMax)*0.5,
          rectRightHalf:rr,rectUpHalf:uu,rectNormal:n,rectTwoSided:light.twoSided,rectGlobalDirections:global,rectSmoothM2:light.smoothM2,sourceRangeM:light.range,
          boxMin:[box.min[0]-boxPad,box.min[1]-boxPad,box.min[2]-boxPad],boxMax:[box.max[0]+boxPad,box.max[1]+boxPad,box.max[2]+boxPad],singleConvex:box.singleConvex===true,upstreamUnoccluded:false});
      }
    }

    // Adding a positive emitter must not reduce the established per-caster
    // sampling lattice. Work increases only because real support was omitted.
    const finalGridDim = emitters.some(e=>e.rectNormal)?Math.ceil(Math.max(48,gridDim)/16)*16:Math.max(48,gridDim);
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

    // The existing uniform holds only 16 emitters. Do not publish a fixed
    // prefix or claim omitted near/pole-crossing projection as known zero.
    // A later complete source-domain representation may remove this limit.
    if(anyHeuristicDrop&&(!input.deferResolve||emitters.length===0)){
      return finish(false,capTruncatedEmitterCount>0?"unsupported-capability":"pending-dependency",
        capTruncatedEmitterCount>0?"unsupported":"pending",casters.length,emitters.length,
        capTruncatedEmitterCount>0?"positive caustic source set exceeds emitter ABI; no prefix published":"positive caustic support omitted upstream or current pinhole/projection ABI cannot represent authored source",cullingCounts);
    }
    if (emitters.length === 0) {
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

    const emitterChunks = Math.max(1, Math.ceil(emitters.length / REFRACTIVE_CAUSTICS_MAX_EMITTERS));
    const prevAccumBuf = this.accumBuf;
    const { accumBuf, tileWordsBuf, indirectBuf, activeTilesView, paramsBuf, paramStride, fallbackRt2Tex } =
      this.ensureResources(input.width, input.height, emitterChunks);
    if (accumBuf !== prevAccumBuf) {
      this.lastStaticPhotonKey = null;
      this.staticPhotonAccumCount = 0;
    }
    const hasNormalRt2 = input.deferredRt2 != null && !input.revertSingleUnionGrid;
    const sourceLease=input.worldSourceLease??0;
    const worldRequested=sourceLease>0&&input.deferResolve===true;
    const anyRectEmitter = emitters.some((emitter) => emitter.rectNormal !== undefined);
    const canCacheStaticPhotons =
      !worldRequested &&
      input.staticCacheKey !== undefined &&
      input.staticCacheKey.length > 0 &&
      !withWpo &&
      !partial;
    let fullStaticPhotonKey: string | null = null;
    if (canCacheStaticPhotons) {
      const parts: string[] = [
        input.staticCacheKey!,
        String(input.width),
        String(input.height),
        String(finalGridDim),
        String(Number(hasNormalRt2)),
        String(Number(input.hasMaskedMaterials === true || input.coverageMaterials != null)),
        String(emitters.length)
      ];
      for (const e of emitters) {
        const rectTag = e.rectNormal
          ? `,${e.rectRightHalf?.[0]},${e.rectRightHalf?.[1]},${e.rectRightHalf?.[2]},${e.rectUpHalf?.[0]},${e.rectUpHalf?.[1]},${e.rectUpHalf?.[2]},${e.rectNormal[0]},${e.rectNormal[1]},${e.rectNormal[2]},${Number(e.rectTwoSided)}`
          : "";
        parts.push(
          `${e.origin[0]},${e.origin[1]},${e.origin[2]},${e.basisDir[0]},${e.basisDir[1]},${e.basisDir[2]},${e.spanU},${e.spanV},${e.maxTraceOrRangeM},${e.radiometry[0]},${e.radiometry[1]},${e.radiometry[2]},${Number(e.isPunctual)}${rectTag}`
        );
      }
      fullStaticPhotonKey = parts.join("|");
    }
    const targetStaticAccum = anyRectEmitter ? 4 : 1;
    const staticKeyMatches = fullStaticPhotonKey !== null && this.lastStaticPhotonKey === fullStaticPhotonKey;
    const staticPhotonCacheHit = staticKeyMatches && this.staticPhotonAccumCount >= targetStaticAccum;
    const staticPhotonAccumContinue =
      staticKeyMatches && !staticPhotonCacheHit && this.staticPhotonAccumCount > 0;
    const nextStaticAccumCount = canCacheStaticPhotons
      ? staticPhotonCacheHit
        ? this.staticPhotonAccumCount
        : staticPhotonAccumContinue
          ? this.staticPhotonAccumCount + 1
          : 1
      : 1;
    const worldArena=this.ensureWorldArena(input.command,emitters,finalGridDim,sourceLease,input.worldPhotonBudgetBytes??0,thresholdCulledEmitterCount+culledIlluminatedCasterCount+(input.unsupportedWorldCasterCount??0));
    const mediumEntries=this.mediumBindings(input);

    const sceneDepthView = createNativeTextureView(input.sceneDepth, { aspect: "depth-only" });
    const coverage = input.coverageMaterials ?? null;
    const hasMask = input.hasMaskedMaterials === true || coverage !== null;
    if (!hasMask) {
      this.retireAlphaContinuation();
    }
    const geometry = input.shadowQuery.geometryAttributeResources;
    const totalPhotons = finalGridDim * finalGridDim * Math.min(REFRACTIVE_CAUSTICS_MAX_EMITTERS,emitters.length);
    const alphaOwner =
      coverage !== null && coverage.materials.hasCoverage && geometry !== null
        ? this.ensureAlphaContinuation(totalPhotons, coverage.materials.capacity, geometry.bankCount, withWpo, partial,physicalWorld)
        : null;
    let totalAlphaSlices = 0;
    if (staticPhotonCacheHit) {
      const batch = emitters.slice(0, Math.min(REFRACTIVE_CAUSTICS_MAX_EMITTERS, emitters.length));
      const packed = packRefractiveCausticsParams(
        {
          viewProjection: input.viewProjection,
          inverseViewProjection: input.inverseViewProjection,
          cameraPosition: input.cameraPosition,
          preExposure: input.preExposure,
          width: input.width,
          height: input.height,
          gridDim: finalGridDim,
          flags: (hasNormalRt2 ? 1 : 0) | (((input.receiverFrameIndex ?? 0) & 127) << 16),
          sampleSeed: 0,
          sourceLease,
          sourceJobBase: 0,
          sunTanRadius: input.sunTanRadius,
          sourceHasAir: !!input.sourceAir,
          sourceClouds: input.sourceClouds,
          accumCount: nextStaticAccumCount,
          emitters: batch
        },
        this.paramsData
      );
      input.command.writeBuffer(paramsBuf, 0, packed, 0, REFRACTIVE_CAUSTICS_PARAMS_BYTES);
    } else {
    if (!staticPhotonAccumContinue) {
      input.command.writeBuffer(indirectBuf, 0, CAUSTIC_INDIRECT_INIT.buffer, 0, CAUSTIC_INDIRECT_BYTES);
      input.command.gpu_encoder.clearBuffer(accumBuf, 0, this.accumBytes);
      input.command.gpu_encoder.clearBuffer(tileWordsBuf, 0, this.tileWordsBytes);
    }
    if (alphaOwner === null && !hasMask) {
      this.alphaTelemetry = {
        active: false,
        maxPhotons: this.alphaContinuation?.maxPhotons ?? 0,
        sliceCapacity: this.alphaContinuation?.sliceCapacity ?? 0,
        encodedSlices: 0,
        wavesPerSlice: 0,
        scratchBytes: this.alphaContinuation?.byteLength ?? 0
      };
      const chunkDispatches: Array<{ readonly group: GPUBindGroup; readonly count: number }> = [];
      for (let base = 0, chunkIdx = 0; base < emitters.length; base += REFRACTIVE_CAUSTICS_MAX_EMITTERS, chunkIdx++) {
        const batch = emitters.slice(base, base + REFRACTIVE_CAUSTICS_MAX_EMITTERS);
        const temporalCausticJitter = worldRequested || batch.some((emitter) => emitter.rectNormal !== undefined);
        const jitterIndex = canCacheStaticPhotons
          ? nextStaticAccumCount - 1
          : (input.receiverFrameIndex ?? 0);
        const sampleSeed =
          ((temporalCausticJitter ? jitterIndex : 0) ^ Math.imul(base, 0x9e3779b9)) >>> 0;
        const packed = packRefractiveCausticsParams(
          {
            viewProjection: input.viewProjection,
            inverseViewProjection: input.inverseViewProjection,
            cameraPosition: input.cameraPosition,
            preExposure: input.preExposure,
            width: input.width,
            height: input.height,
            gridDim: finalGridDim,
            flags: (hasNormalRt2 ? 1 : 0) | (worldRequested ? 2 : 0) | (((input.receiverFrameIndex ?? 0) & 127) << 16),
            sampleSeed,
            sourceLease,
            sourceJobBase: base,
            sunTanRadius: input.sunTanRadius,
            sourceHasAir: !!input.sourceAir,
            sourceClouds: input.sourceClouds,
            accumCount: nextStaticAccumCount,
            emitters: batch
          },
          this.paramsData
        );
        const chunkOffset = chunkIdx * paramStride;
        input.command.writeBuffer(paramsBuf, chunkOffset, packed, 0, REFRACTIVE_CAUSTICS_PARAMS_BYTES);
        const splatG0 = this.bindGroups.create(this.device, {
          layout: pipelineState.splatG0Layout,
          entries: [
            {
              binding: 0,
              resource: {
                buffer: paramsBuf,
                offset: chunkOffset,
                size: REFRACTIVE_CAUSTICS_PARAMS_BYTES
              }
            },
            { binding: 1, resource: sceneDepthView },
            { binding: 2, resource: { buffer: accumBuf } },
            { binding: 3, resource: { buffer: tileWordsBuf } },
            { binding: 4, resource: { buffer: indirectBuf } },
            { binding: 5, resource: activeTilesView },
            { binding: 6, resource: { buffer: worldArena } },
            ...mediumEntries
          ]
        });
        chunkDispatches.push({ group: splatG0, count: batch.length });
      }
      const splatPass = beginNativeComputePass(input.command.gpu_encoder, 384, {
        label: "Caustics/RefractivePhotonSplat"
      });
      splatPass.setPipeline(pipelineState.splatPipeline);
      splatPass.setBindGroup(1, g1);
      const groupsX = Math.ceil(finalGridDim / 8);
      const groupsY = Math.ceil(finalGridDim / 4);
      for (const dispatch of chunkDispatches) {
        splatPass.setBindGroup(0, dispatch.group);
        splatPass.dispatchWorkgroups(groupsX, groupsY, dispatch.count);
      }
      splatPass.end();
    } else {
      for (let base = 0; base < emitters.length; base += REFRACTIVE_CAUSTICS_MAX_EMITTERS) {
        const batch = emitters.slice(base, base + REFRACTIVE_CAUSTICS_MAX_EMITTERS);
        const temporalCausticJitter = worldRequested || batch.some((emitter) => emitter.rectNormal !== undefined);
        const jitterIndex = canCacheStaticPhotons
          ? nextStaticAccumCount - 1
          : (input.receiverFrameIndex ?? 0);
        const sampleSeed =
          ((temporalCausticJitter ? jitterIndex : 0) ^ Math.imul(base, 0x9e3779b9)) >>> 0;
        const packed = packRefractiveCausticsParams(
          {
            viewProjection: input.viewProjection,
            inverseViewProjection: input.inverseViewProjection,
            cameraPosition: input.cameraPosition,
            preExposure: input.preExposure,
            width: input.width,
            height: input.height,
            gridDim: finalGridDim,
            flags: (hasNormalRt2 ? 1 : 0) | (worldRequested ? 2 : 0) | (((input.receiverFrameIndex ?? 0) & 127) << 16),
            sampleSeed,
            sourceLease,
            sourceJobBase: base,
            sunTanRadius: input.sunTanRadius,
            sourceHasAir: !!input.sourceAir,
            sourceClouds: input.sourceClouds,
            accumCount: nextStaticAccumCount,
            emitters: batch
          },
          this.paramsData
        );
        input.command.writeBuffer(paramsBuf, 0, packed, 0, REFRACTIVE_CAUSTICS_PARAMS_BYTES);
        let alphaResult = null;
        if (alphaOwner !== null && coverage !== null) {
          const feedback = coverage.acquireVtQueryFeedback(input.command);
          alphaResult = alphaOwner.encodeFrame(input.command, input.shadowQuery, coverage.materials, {
            paramsBuf,
            sceneDepthView,
            worldArena,
            mediumEntries,
            accumBuf,
            tileWordsBuf,
            indirectBuf,
            activeTilesView,
            gridDim: finalGridDim,
            emitterCount: batch.length,
            waves: Math.min(GI_MAX_MASK_CONTINUATION_STEPS, 4),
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
            encodedSlices: (totalAlphaSlices += alphaResult.encodedSlices),
            wavesPerSlice: alphaResult.wavesPerSlice,
            scratchBytes: alphaResult.scratchBytes
          };
        }
      }
    }
    if (fullStaticPhotonKey !== null) {
      const committedKey = fullStaticPhotonKey;
      const prevCount = staticPhotonAccumContinue ? this.staticPhotonAccumCount : 0;
      this.lastStaticPhotonKey = committedKey;
      this.staticPhotonAccumCount = nextStaticAccumCount;
      (
        input.command as {
          readonly onAborted?: { addOne(cb: () => void): void };
        }
      ).onAborted?.addOne(() => {
        if (this.lastStaticPhotonKey === committedKey && this.staticPhotonAccumCount === nextStaticAccumCount) {
          this.staticPhotonAccumCount = prevCount;
          if (prevCount === 0) {
            this.lastStaticPhotonKey = null;
          }
        }
      });
    } else {
      this.lastStaticPhotonKey = null;
      this.staticPhotonAccumCount = 0;
    }
    }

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

    const result=finish(
      true,"encoded",worldRequested?"provisional-approx":"pending",casters.length,emitters.length,worldRequested?"bounded actual solid-chain photon product; total path ownership unresolved":"caustics GPU pending counter unread",cullingCounts
    );
    if(worldRequested&&commandId!==null){
      this.worldProduct=Object.freeze({events:worldArena,args:worldArena,eventsOffsetBytes:CAUSTIC_WORLD_HEADER_BYTES+this.worldSupportSlots*CAUSTIC_WORLD_EVENT_BYTES,capacity:this.worldArenaCapacity,commandId,leaseSerial:sourceLease,supports:worldArena,supportOffsetBytes:CAUSTIC_WORLD_HEADER_BYTES,supportCount:this.worldSupportCount,hasSingularSource:emitters.some(e=>e.casterIdentity?.[0]!==undefined&&e.casterIdentity[0]!==0xffffffff&&e.sourceIdentity!==undefined&&e.sourceIdentity[0]!==0xffffffff&&e.sourceIdentity[3]!==0&&(e.sourceIdentity[2]===1||e.sourceIdentity[2]===2)&&(e.lightRadiusM??0)===0)});
      input.command.onAborted.addOne(()=>{if(this.worldProduct?.commandId===commandId)this.worldProduct=null;});
    }
    this.currentResolve={command:input.command,pipeline:pipelineState,result};
    if(!input.deferResolve){
      if(!input.hdrIn||!input.hdrOut||!input.deferredRt0)throw Error("caustic resolve requires actual HDR/GBuffer input/output");
      this.resolveCurrentPhotonProducts(input.command,{...input,hdrIn:input.hdrIn,hdrOut:input.hdrOut,deferredRt0:input.deferredRt0});
    }
    return result;
  }
  resolveCurrentPhotonProducts(command:GPUCommandContext,input:{width:number;height:number;deferredRt0:GPUTexture;deferredRt2?:GPUTexture|null;sceneDepth:GPUTexture;hdrIn:GPUTexture;hdrOut:GPUTexture;receiver?:{rt1:GPUTexture;winner:GPUTexture;instances:GPUBuffer;ordinals:GPUBuffer;closurePool:GPUBuffer|null}}):RefractiveCausticsEncodeResult|null{
    const current=this.currentResolve;
    if(!current||current.command!==command||!this.paramsBuf||!this.accumBuf||!this.indirectBuf||!this.activeTilesView||!this.fallbackRt2Tex)return null;
    const pipelineState=current.pipeline,paramsBuf=this.paramsBuf,accumBuf=this.accumBuf,indirectBuf=this.indirectBuf,activeTilesView=this.activeTilesView,fallbackRt2Tex=this.fallbackRt2Tex;
    const sceneDepthView = createNativeTextureView(input.sceneDepth);
    command.gpu_encoder.copyTextureToTexture({texture:input.hdrIn},{texture:input.hdrOut},[input.width,input.height,1]);
    const source=this.currentWorldPhotonProduct(command);
    if(source&&!source.hasSingularSource){this.currentResolve=null;return current.result;}
    if(source&&(!input.receiver||!input.deferredRt2||!this.tileWordsBuf)){
      const pending=Object.freeze({...current.result,qualification:"pending" as const,reason:"current singular caustic Native receiver closure/identity unavailable"});
      this.lastEncodeResultValue=pending;this.currentResolve=null;return pending;
    }
    if (source && this.tileWordsBuf && input.receiver && input.deferredRt2 && pipelineState.screenEventPipeline) {
      const receiver=input.receiver;
      if(!receiver.closurePool&&!this.zeroClosurePool){
        // Actual no-extended-material sparse pool marker, never a fake closure.
        this.zeroClosurePool=this.device.createBuffer({label:"caustic absent Native sparse closure pool",size:16,usage:GPUBufferUsage.STORAGE});
        this.track(this.zeroClosurePool,"buffer",16,this.zeroClosurePool.label);
      }
      const group=this.bindGroups.create(this.device,{layout:pipelineState.screenEventLayout,entries:[
        {binding:0,resource:{buffer:paramsBuf,offset:0,size:REFRACTIVE_CAUSTICS_PARAMS_BYTES}},{binding:1,resource:sceneDepthView},
        {binding:2,resource:{buffer:accumBuf}},{binding:3,resource:{buffer:this.tileWordsBuf}},
        {binding:4,resource:{buffer:indirectBuf}},{binding:5,resource:activeTilesView},{binding:6,resource:{buffer:source.events}},
        {binding:7,resource:createNativeTextureView(input.deferredRt0)},{binding:8,resource:createNativeTextureView(receiver.rt1)},
        {binding:9,resource:createNativeTextureView(input.deferredRt2)},{binding:10,resource:createNativeTextureView(receiver.winner)},
        {binding:11,resource:{buffer:receiver.instances}},{binding:12,resource:{buffer:receiver.ordinals}},
        {binding:13,resource:{buffer:receiver.closurePool??this.zeroClosurePool!}}
      ]});
      const pass=beginNativeComputePass(command.gpu_encoder,384,{label:"Caustics/CurrentWorldEventsScreenSplat"});
      pass.setPipeline(pipelineState.screenEventPipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroupsIndirect(source.args,0);pass.end();
    }
    const rt2Tex = input.deferredRt2 ?? fallbackRt2Tex;
    const resolveG0 = this.bindGroups.create(this.device, {
      layout: pipelineState.resolveLayout,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: paramsBuf,
            offset: 0,
            size: REFRACTIVE_CAUSTICS_PARAMS_BYTES
          }
        },
        { binding: 1, resource: createNativeTextureView(input.deferredRt0) },
        { binding: 2, resource: createNativeTextureView(rt2Tex) },
        { binding: 3, resource: sceneDepthView },
        { binding: 4, resource: { buffer: accumBuf } },
        { binding: 5, resource: createNativeTextureView(input.hdrIn) },
        { binding: 6, resource: createNativeTextureView(input.hdrOut) },
        { binding: 7, resource: activeTilesView },
        { binding: 8, resource: createNativeTextureView(input.receiver?.winner ?? fallbackRt2Tex) }
      ]
    });
    const resolvePass = beginNativeComputePass(command.gpu_encoder, 385, {
      label: "Caustics/BilateralResolve"
    });
    resolvePass.setPipeline(pipelineState.resolvePipeline);
    resolvePass.setBindGroup(0, resolveG0);
    resolvePass.dispatchWorkgroupsIndirect(indirectBuf, 0);
    resolvePass.end();

    this.currentResolve=null;
    return current.result;
  }

  destroy(): void {
    this.destroyed = true;
    this.releaseResources(true);
    this.pipelineStates.clear();
    this.pipelineReady.clear();
    this.bindGroups.clear();
  }
}

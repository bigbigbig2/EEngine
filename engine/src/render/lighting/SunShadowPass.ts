import { foliageWindConsumerLayoutEntries } from "../../shaders/foliage/foliage_wind.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { NATIVE_TEMPORAL_IDENTITY_FORMAT, NATIVE_TEMPORAL_SEED_VIEW_BYTES } from "../../gpu/FinalPixelAbi.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { GPU_INSTANCE_RECORD_STRIDE } from "../../gpu/GpuInstanceAbi.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue,
  PipelineDeviceDestroyedError
} from "../../gpu/PipelineCompilationQueue.js";
import {
  estimateTextureBytes,
  type ResourceAccounting,
  type ResourceHandle
} from "../../gpu/ResourceAccounting.js";
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";
import type {GiBroadUncertainRiskResources} from "../gi/GiBroadUncertainRisk.js";
import {
  SUN_SHADOW_PYR_DOWN_WGSL,
  SUN_SHADOW_PYR_DOWN_12_WGSL,
  SUN_SHADOW_ACTIVE_TILE_HEADER_WORDS,
  sunShadowActiveTileBytes,
  SUN_SHADOW_TILE_EVIDENCE_BYTES,
  SUN_CERT_PIXEL_AUDIT_HEADER_WORDS,SUN_CERT_PIXEL_AUDIT_STRIDE_WORDS,
  SUN_SHADOW_V2_DEFAULT_CONTACT_MAX_DIST_M,
  SUN_SHADOW_V2_DEFAULT_CWBVH_START_M,
  SUN_SHADOW_V2_DEFAULT_HANDOFF_END_M,
  SUN_SHADOW_V2_DEFAULT_HANDOFF_START_M,
  SUN_SHADOW_V2_MAX_NEFF,
  SUN_SHADOW_V2_MAX_TRANS_BOXES,
  SUN_SHADOW_V2_PARAMS_BYTES,
  packSunShadowV2Params,
  sunShadowClassifyAndPreMarchWgsl,
  sunShadowDistanceHaloWgsl,
  sunShadowCwbvh8ActiveTilesWgsl,
  sunShadowCwbvh8TransCoarseWgsl,
  sunShadowCwbvh8TransResolveWgsl,
  sunShadowCwbvh8TransRefineWgsl,
  sunShadowAlphaPartitionWgsl,
  sunShadowInlineAlphaResolveWgsl,
  sunShadowDilateAndPyr0Wgsl,
  sunShadowSigmaResolveWgsl,
  sunShadowTemporalAccumWgsl,
  type SunShadowClassifyMode
} from "../../shaders/lighting/sun_shadow_v2.js";

const SCOPE_SUN_SHADOW_CLASSIFY = 362;
const SCOPE_SUN_SHADOW_CWBVH8 = 378;

function clusterTransparentCasterBoxes(
  boxes: readonly { readonly min: readonly [number, number, number]; readonly max: readonly [number, number, number] }[],
  pad: number,
  maxBoxes: number
): { readonly min: readonly [number, number, number]; readonly max: readonly [number, number, number] }[] {
  const work: [number, number, number, number, number, number][] = [];
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!;
    work.push([
      b.min[0] - pad,
      b.min[1] - pad,
      b.min[2] - pad,
      b.max[0] + pad,
      b.max[1] + pad,
      b.max[2] + pad
    ]);
  }
  const boxMetric = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number => {
    const dx = Math.max(0, x1 - x0);
    const dy = Math.max(0, y1 - y0);
    const dz = Math.max(0, z1 - z0);
    return dx * dy * dz + (dx * dy + dy * dz + dz * dx);
  };
  while (work.length > maxBoxes) {
    let bestI = 0;
    let bestJ = 1;
    let bestCost = Infinity;
    for (let i = 0; i < work.length; i++) {
      const a = work[i]!;
      const costA = boxMetric(a[0], a[1], a[2], a[3], a[4], a[5]);
      for (let j = i + 1; j < work.length; j++) {
        const b = work[j]!;
        const costB = boxMetric(b[0], b[1], b[2], b[3], b[4], b[5]);
        const ux0 = Math.min(a[0], b[0]);
        const uy0 = Math.min(a[1], b[1]);
        const uz0 = Math.min(a[2], b[2]);
        const ux1 = Math.max(a[3], b[3]);
        const uy1 = Math.max(a[4], b[4]);
        const uz1 = Math.max(a[5], b[5]);
        const delta = boxMetric(ux0, uy0, uz0, ux1, uy1, uz1) - (costA + costB);
        if (delta < bestCost) {
          bestCost = delta;
          bestI = i;
          bestJ = j;
        }
      }
    }
    const a = work[bestI]!;
    const b = work[bestJ]!;
    a[0] = Math.min(a[0], b[0]);
    a[1] = Math.min(a[1], b[1]);
    a[2] = Math.min(a[2], b[2]);
    a[3] = Math.max(a[3], b[3]);
    a[4] = Math.max(a[4], b[4]);
    a[5] = Math.max(a[5], b[5]);
    work[bestJ] = work[work.length - 1]!;
    work.pop();
  }
  return work.map((c) => ({
    min: [c[0], c[1], c[2]] as const,
    max: [c[3], c[4], c[5]] as const
  }));
}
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

export interface TransparentShadowCasterBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  /** World-space minimum Y across all scene instances, used to bound the sun shadow prism conservatively. */
  readonly sceneMinY: number;
  /** Optional tight per-object transparent caster AABBs (sun-cone filtered) for exact per-box VSM HZB culling. */
  readonly boxes?: readonly {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  }[];
}

export interface MovingShadowCasterBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly boxes?: readonly {
    readonly slot: number;
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  }[];
}

export interface SunShadowEncodeInputs {
  readonly width: number;
  readonly height: number;
  readonly settings: GPUBuffer;
  readonly lightingEntries: readonly GPUBindGroupEntry[];
  /** Explicitly binds `groundCoverDepth ?? result.frame.depth` so 215k grass blades receive shadows. */
  readonly contactDepthTexture: GPUTexture;
  /** Actual native main receiver depth (only differs when procedural ground-cover wins). */
  readonly nativeReceiverDepthTexture?:GPUTexture|null;
  readonly previousDepthTexture?: GPUTexture | null;
  readonly currentIdentityTexture?: GPUTexture | null;
  readonly previousIdentityTexture?: GPUTexture | null;
  readonly sourceInstancesBuffer?: GPUBuffer | null;
  readonly deferredRt2View?: GPUTextureView | null;
  /** Existing real first-winner lobe data, bound only for admitted authored source closures. */
  readonly independentSourceLobes?: GPUTextureView | null;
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
  readonly wpoTicked?: boolean;
  readonly wpoDisableDistanceM: number;
  readonly shadowQuery?: GiSceneQuery | null;
  readonly broadUncertainRisk?:GiBroadUncertainRiskResources|null;
  /** World-space union bounds of transparent shadow casters + sceneMinY for conservative frustum/per-ray culling. */
  readonly transparentCasterBounds?: TransparentShadowCasterBounds | null;
  /** Column-major camera view-projection matrix (WebGPU [0, 1] Reverse-Z) for conservative shadow-prism frustum cull. */
  readonly viewProjectionMatrix?: ArrayLike<number> | null;
  /** Unjittered camera view-projection matrix for exact static-camera detection. */
  readonly unjitteredViewProjMatrix?: ArrayLike<number> | null;
  /** Conservative upper bound (m) on distance from camera to any frustum-visible receiver AABB. */
  readonly maxVisibleReceiverDistM?: number;
  /** True when uninstanced groundCoverDepth is merged into contactDepthTexture. */
  readonly hasGroundCover?: boolean;
  /** True when at least one rigid scene instance moved in this frame. */
  readonly hasMovingInstances?: boolean;
  /** World-space union AABB (old + new) of moving casters on this frame; null = unbounded moving fallback. */
  readonly movingCasterBounds?: MovingShadowCasterBounds | null;
}

interface PipelineEntry {
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
  layouts?: readonly GPUBindGroupLayout[];
}

// Three indirect dispatch structs (48 B): [0..3]=opaque, [4..7]=trans tiles, [8..11]=trans coarse quad-groups.
const TILE_INDIRECT_RESET = new Uint32Array([
  0, 1, 1, 0,
  0, 1, 1, 0,
  0, 1, 1, 0
]);
const SINGLE_INDIRECT_RESET = new Uint32Array([0, 1, 1, 0]);
const ACTIVE_TILE_HEADER_RESET = new Uint32Array(SUN_SHADOW_ACTIVE_TILE_HEADER_WORDS);
const TRACE_AUDIT_BYTES = SUN_CERT_PIXEL_AUDIT_HEADER_WORDS * 4;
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
  private readonly distanceHaloPipelines = new Map<string,PipelineEntry>();
  private readonly cwbvhPipelines = new Map<string, PipelineEntry>();
  private readonly transCoarsePipelines = new Map<string, PipelineEntry>();
  private readonly transRefinePipelines = new Map<string, PipelineEntry>();
  private transResolvePipeline: PipelineEntry | null = null;
  private readonly alphaPipelines = new Map<string, PipelineEntry>();
  private alphaChunkArgs: GPUBuffer | null = null;
  private readonly temporalPipelines = new Map<string, PipelineEntry>();
  private readonly dilatePyr0Pipelines = new Map<boolean, PipelineEntry>();
  private readonly sigmaPipelines = new Map<string, PipelineEntry>();
  private pyrDownPipeline: PipelineEntry | null = null;
  private pyrDown12Pipeline: PipelineEntry | null = null;
  private readonly bindGroups = new GpuBindGroupCache();

  private readonly handles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private size: readonly [number, number] = [0, 0];
  private pyrDims: readonly [number, number, number, number, number, number] = [1, 1, 1, 1, 1, 1];
  private paramsBuffer: GPUBuffer | null = null;
  private readonly paramsData = new ArrayBuffer(SUN_SHADOW_V2_PARAMS_BYTES);
  private pyr1DimsBuffer: GPUBuffer | null = null;
  private pyr2DimsBuffer: GPUBuffer | null = null;
  private rawVisDistBuffer: GPUBuffer | null = null;
  private activeTilesBuffer: GPUBuffer | null = null;
  private tileFlagsBuffer: GPUBuffer | null = null;
  private tileEvidenceBuffer: GPUBuffer | null = null;
  private tileIndirectBuffer: GPUBuffer | null = null;
  private transRefineIndirectBuffer: GPUBuffer | null = null;
  private sigmaIndirectBuffer: GPUBuffer | null = null;
  private traceAuditBuffer: GPUBuffer | null = null;
  private maxActiveTiles = 0;
  /** R2.10/R2.11/R2.12 diagnostic switches (default false; 0 B and 0 runtime overhead when false). */
  public certAuditForceTrace = false;
  public disableTileEvidence = false;
  public disableHardHistoryForAudit = false; // isolates R2.12, not Stage1/2 certificates
  public traceAuditEnabled = false;
  /** Cold route selection for exact same-quality Sun candidate trial; default remains verified until ordinary net win. */
  public tileCandidateTraversalEnabled = false;
  /** Independent scalar exact work-elimination candidate; no changed ray or material. */
  public leanOpaqueTraversalEnabled = false;
  private lastLeanOpaquePipeline=false;
  get lastUsedLeanOpaquePipeline():boolean{return this.lastLeanOpaquePipeline;}
  /** Actual encoded route witness, not proof that any individual tile admitted. */
  private lastTileCandidatePipeline=false;
  get lastUsedTileCandidatePipeline():boolean{return this.lastTileCandidatePipeline;}
  /** Explicit cold per-pixel certificate receipts; no extra production storage. */
  public certPixelAuditEnabled=false;
  public splitSigmaPassForTiming = false;
  /** Diagnostic lower limit only; production uses the actual device limit. */
  public dispatchLimitForTesting: number | null = null;
  /** Cold oracle only: request smaller ordinary alpha admission; never drop lanes. */
  public alphaBatchLanesForTesting: number | null = null;
  private destroyed = false;
  private lastUseCwbvh = false;
  private lastPrimarySmrt=false;
  private lastEncodedPrimarySmrt=false;
  get lastUsedPrimarySmrt():boolean{return this.lastEncodedPrimarySmrt;}
  private movingInstanceHold = 0;
  private movingUnboundedHold = 0;
  private readonly movingBoundsRing: (MovingShadowCasterBounds | null)[] = [null, null, null];
  private movingBoundsSlot = 0;
  private prevUnjitteredVp: Float32Array | null = null;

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
  private dummyIdentity: GPUTexture | null = null;
  private dummyIdentityView: GPUTextureView | null = null;
  private dummyInstances: GPUBuffer | null = null;
  private dummyCullAux: GPUBuffer | null = null;
  private dummySeedView: GPUBuffer | null = null;

  private historyIndex = 0;
  private historyValid = false;
  private staticStableFrames = 0;
  private prevJitter: readonly [number, number] = [0, 0];
  private prevSunDir: readonly [number, number, number] | null = null;
  private prevShadowOpticsEpoch: number | null = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  /** Cold read-only access to R2.10/R2.11 solar certificate, raw visibility, and optional trace-audit buffers. */
  get tileEvidenceAudit(): Readonly<{
    width: number;
    height: number;
    tilesX: number;
    tilesY: number;
    tileCount: number;
    tileEvidenceBuffer: GPUBuffer | null;
    rawVisDistBuffer: GPUBuffer | null;
    activeTilesBuffer: GPUBuffer | null;
    tileIndirectBuffer: GPUBuffer | null;
    sigmaIndirectBuffer: GPUBuffer | null;
    tileFlagsBuffer: GPUBuffer | null;
    traceAuditBuffer: GPUBuffer | null;
    certPixelAuditWords:number;
    alphaChunkArgs: GPUBuffer | null;
  }> {
    const [w, h] = this.size;
    return {
      width: w,
      height: h,
      tilesX: Math.ceil(w / 8),
      tilesY: Math.ceil(h / 8),
      tileCount: this.maxActiveTiles,
      tileEvidenceBuffer: this.tileEvidenceBuffer,
      rawVisDistBuffer: this.rawVisDistBuffer,
      activeTilesBuffer: this.activeTilesBuffer,
      tileIndirectBuffer: this.tileIndirectBuffer,
      sigmaIndirectBuffer: this.sigmaIndirectBuffer,
      tileFlagsBuffer: this.tileFlagsBuffer,
      traceAuditBuffer: this.traceAuditBuffer,
      certPixelAuditWords:this.certPixelAuditEnabled?SUN_CERT_PIXEL_AUDIT_STRIDE_WORDS:0,
      alphaChunkArgs: this.alphaChunkArgs
    };
  }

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

  private makeInlineShadowLayout(withWpo=false,partial=false): GPUBindGroupLayout {
    const roStorage = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    return this.device.createBindGroupLayout({
      label: "SunShadow/cwbvh8-g1",
      entries: [
        roStorage(0),
        partial?{binding:1,visibility:COMPUTE,buffer:{type:"storage"}}:roStorage(1),
        roStorage(2),
        roStorage(3),
        roStorage(4),
        roStorage(5),
        roStorage(6),
        roStorage(7),
        roStorage(8),
        { binding: 9, visibility: COMPUTE, buffer: { type: "uniform" } },
        roStorage(10),
        ...(withWpo?[{binding:11,visibility:COMPUTE,buffer:{type:"uniform" as const}},...foliageWindConsumerLayoutEntries(12,13,14,COMPUTE)]:[])
      ]
    });
  }

  private ensureClassifyPipeline(
    vsmFilter: VsmFilterMode,
    vsmActive: boolean,
    mode: SunShadowClassifyMode,
    hasRt2: boolean,
    needFarSmrt = true,
    priority = PipelineCompilationPriority.Normal,
    certPixelAudit=false,
    independentSource=false,typedLanes=false,primarySmrt=false,primaryReceiverDepth=false
  ): PipelineEntry {
    const effectiveFilter = mode === "smrt" ? "smrt" : mode === "point" ? "point" : vsmFilter;
    const effFar = mode === "smrt" ? needFarSmrt : true;
    const key = `${effectiveFilter}/${Number(vsmActive)}/${mode}/${Number(hasRt2)}/${Number(effFar)}/${Number(certPixelAudit)}/${Number(independentSource)}/${Number(typedLanes)}/${Number(primarySmrt)}/${Number(primaryReceiverDepth)}`;
    let entry = this.classifyPipelines.get(key);
    if (entry !== undefined) {
      return entry;
    }
    const isSmrt = mode === "smrt";
    const g0Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
      ...(hasRt2 ? [{ binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" as const } }] : []),
      ...(independentSource && hasRt2 ? [{ binding: 12, visibility: COMPUTE, texture: { sampleType: "uint" as const } }] : []),
      { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 3, visibility: COMPUTE, buffer: { type: "uniform" } },
      ...(vsmActive && isSmrt
        ? [{ binding: 4, visibility: COMPUTE, buffer: { type: "read-only-storage" as const } }]
        : []),
      { binding: 5, visibility: COMPUTE, buffer: { type: "storage" } },
      ...(isSmrt
        ? [
            { binding: 6, visibility: COMPUTE, buffer: { type: "storage" as const } },
            { binding: 7, visibility: COMPUTE, buffer: { type: "storage" as const } },
            { binding: 9, visibility: COMPUTE, buffer: { type: "storage" as const } },
            { binding: 10, visibility: COMPUTE, buffer: { type: "storage" as const } },
            ...(certPixelAudit?[{binding:11,visibility:COMPUTE,buffer:{type:"storage" as const}}]:[]),
            ...(primarySmrt?[{binding:13,visibility:COMPUTE,buffer:{type:"read-only-storage" as const}}]:[]),
            ...(primaryReceiverDepth?[{binding:14,visibility:COMPUTE,texture:{sampleType:"depth" as const}}]:[])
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
      code: sunShadowClassifyAndPreMarchWgsl(vsmFilter, vsmActive, mode, hasRt2, effFar,certPixelAudit,independentSource,typedLanes,primarySmrt,primaryReceiverDepth)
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
        .catch((error: unknown) => {
          if (this.destroyed && error instanceof PipelineDeviceDestroyedError) {
            return;
          }
          throw error;
        })
    };
    this.classifyPipelines.set(key, created);
    return created;
  }

  private ensureDistanceHaloPipeline(audit:boolean,priority=PipelineCompilationPriority.Normal,typedLanes=false):PipelineEntry {
    const key=`${Number(audit)}/${Number(typedLanes)}`;
    const existing=this.distanceHaloPipelines.get(key);
    if(existing!==undefined)return existing;
    const entries:GPUBindGroupLayoutEntry[]=[
      {binding:0,visibility:COMPUTE,buffer:{type:"uniform"}},
      ...Array.from({length:audit?6:5},(_,i):GPUBindGroupLayoutEntry=>({binding:i+1,visibility:COMPUTE,buffer:{type:"storage"}}))
    ];
    const layouts=[this.device.createBindGroupLayout({label:"SunShadow/distance-halo-g0",entries})] as const;
    const module=this.device.createShaderModule({label:"SunShadow/distance-halo",code:sunShadowDistanceHaloWgsl(audit,typedLanes)});
    const created:PipelineEntry={layouts,ready:PipelineCompilationQueue.forDevice(this.device).run(
      ()=>this.device.createComputePipelineAsync({label:"SunShadow/distance-halo",layout:this.device.createPipelineLayout({bindGroupLayouts:layouts}),compute:{module,entryPoint:"main"}}),
      "SunShadow/distance-halo",priority
    ).then(p=>{created.pipeline=p;}).catch(error=>{
      if(this.destroyed&&error instanceof PipelineDeviceDestroyedError)return;
      throw error;
    })};
    this.distanceHaloPipelines.set(key,created);
    return created;
  }

  private ensureCwbvhPipeline(
    transmissive: boolean,
    hasRt2: boolean,
    hasAlphaOmm: boolean,
    traceAudit = false,
    priority = PipelineCompilationPriority.Normal,
    alphaBatch = false,
    independentSource=false,
    tileCandidates=false,withWpo=false,partial=false,leanOpaque=false,typedLanes=false
  ): PipelineEntry {
    const key = `${Number(transmissive)}/${Number(hasRt2)}/${Number(hasAlphaOmm)}/${Number(traceAudit)}/${Number(alphaBatch)}/${Number(independentSource)}/${Number(tileCandidates)}/${Number(withWpo)}/${Number(partial)}/${Number(leanOpaque)}/${Number(typedLanes)}`;
    let entry = this.cwbvhPipelines.get(key);
    if (entry !== undefined) {
      return entry;
    }
    const g0Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
      ...(hasRt2 ? [{ binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" as const } }] : []),
      ...(independentSource && hasRt2 ? [{ binding: 12, visibility: COMPUTE, texture: { sampleType: "uint" as const } }] : []),
      { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 3, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 4, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 5, visibility: COMPUTE, buffer: { type: "storage" } }
    ];
    if (transmissive) {
      g0Entries.push({ binding: 6, visibility: COMPUTE, buffer: { type: "storage" } });
    }
    if (traceAudit) {
      g0Entries.push({ binding: 7, visibility: COMPUTE, buffer: { type: "storage" } });
    }
    if (alphaBatch) {
      g0Entries.push({ binding:8,visibility:COMPUTE,buffer:{type:"storage"} },
        { binding:9,visibility:COMPUTE,buffer:{type:"storage"} },
        { binding:10,visibility:COMPUTE,buffer:{type:"uniform",hasDynamicOffset:true,minBindingSize:16} });
    }
    const layouts = [
      this.device.createBindGroupLayout({
        label: `SunShadow/cwbvh8-g0/${key}`,
        entries: g0Entries
      }),
      this.makeInlineShadowLayout(withWpo,partial)
    ] as const;
    const queue = PipelineCompilationQueue.forDevice(this.device);
    const mod = this.device.createShaderModule({
      label: `SunShadow/cwbvh8/${key}`,
      code: sunShadowCwbvh8ActiveTilesWgsl(transmissive, hasRt2, hasAlphaOmm, traceAudit, alphaBatch,independentSource,tileCandidates,withWpo,partial,leanOpaque,typedLanes)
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
        .catch((error: unknown) => {
          if (this.destroyed && error instanceof PipelineDeviceDestroyedError) {
            return;
          }
          throw error;
        })
    };
    this.cwbvhPipelines.set(key, created);
    return created;
  }

  private ensureAdaptiveTransPipelines(
    hasRt2: boolean,
    independentSource: boolean,
    withWpo: boolean,
    partial: boolean,
    priority = PipelineCompilationPriority.Normal
  ): readonly [PipelineEntry, PipelineEntry, PipelineEntry] {
    const key = `${Number(hasRt2)}/${Number(independentSource)}/${Number(withWpo)}/${Number(partial)}`;
    const queue = PipelineCompilationQueue.forDevice(this.device);

    let coarseEntry = this.transCoarsePipelines.get(key);
    if (coarseEntry === undefined) {
      const g0Entries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        ...(hasRt2 ? [{ binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" as const } }] : []),
        ...(independentSource && hasRt2 ? [{ binding: 12, visibility: COMPUTE, texture: { sampleType: "uint" as const } }] : []),
        { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 3, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 4, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 6, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 7, visibility: COMPUTE, buffer: { type: "storage" } }
      ];
      const layouts = [
        this.device.createBindGroupLayout({
          label: `SunShadow/trans-coarse-g0/${key}`,
          entries: g0Entries
        }),
        this.makeInlineShadowLayout(withWpo, partial)
      ] as const;
      const mod = this.device.createShaderModule({
        label: `SunShadow/trans-coarse/${key}`,
        code: sunShadowCwbvh8TransCoarseWgsl(hasRt2, independentSource, partial)
      });
      const created: PipelineEntry = {
        layouts,
        ready: queue
          .run(
            () =>
              this.device.createComputePipelineAsync({
                label: `SunShadow/trans-coarse/${key}`,
                layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
                compute: { module: mod, entryPoint: "main" }
              }),
            `SunShadow/trans-coarse/${key}`,
            priority
          )
          .then((pipeline) => {
            created.pipeline = pipeline;
          })
          .catch((error: unknown) => {
            if (this.destroyed && error instanceof PipelineDeviceDestroyedError) {
              return;
            }
            throw error;
          })
      };
      this.transCoarsePipelines.set(key, created);
      coarseEntry = created;
    }

    if (this.transResolvePipeline === null) {
      const layouts = [
        this.device.createBindGroupLayout({
          label: "SunShadow/trans-resolve-g0",
          entries: [
            { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: COMPUTE, texture: { sampleType: "depth" } },
            { binding: 2, visibility: COMPUTE, buffer: { type: "uniform" } },
            { binding: 3, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 4, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 5, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 6, visibility: COMPUTE, buffer: { type: "storage" } },
            { binding: 7, visibility: COMPUTE, buffer: { type: "storage" } },
            { binding: 8, visibility: COMPUTE, buffer: { type: "storage" } },
            { binding: 9, visibility: COMPUTE, buffer: { type: "storage" } }
          ]
        })
      ] as const;
      const mod = this.device.createShaderModule({
        label: "SunShadow/trans-resolve",
        code: sunShadowCwbvh8TransResolveWgsl()
      });
      const created: PipelineEntry = {
        layouts,
        ready: queue
          .run(
            () =>
              this.device.createComputePipelineAsync({
                label: "SunShadow/trans-resolve",
                layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
                compute: { module: mod, entryPoint: "main" }
              }),
            "SunShadow/trans-resolve",
            priority
          )
          .then((pipeline) => {
            created.pipeline = pipeline;
          })
          .catch((error: unknown) => {
            if (this.destroyed && error instanceof PipelineDeviceDestroyedError) {
              return;
            }
            throw error;
          })
      };
      this.transResolvePipeline = created;
    }

    let refineEntry = this.transRefinePipelines.get(key);
    if (refineEntry === undefined) {
      const g0Entries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        ...(hasRt2 ? [{ binding: 1, visibility: COMPUTE, texture: { sampleType: "uint" as const } }] : []),
        ...(independentSource && hasRt2 ? [{ binding: 12, visibility: COMPUTE, texture: { sampleType: "uint" as const } }] : []),
        { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 3, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 4, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 6, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 7, visibility: COMPUTE, buffer: { type: "read-only-storage" } }
      ];
      const layouts = [
        this.device.createBindGroupLayout({
          label: `SunShadow/trans-refine-g0/${key}`,
          entries: g0Entries
        }),
        this.makeInlineShadowLayout(withWpo, partial)
      ] as const;
      const mod = this.device.createShaderModule({
        label: `SunShadow/trans-refine/${key}`,
        code: sunShadowCwbvh8TransRefineWgsl(hasRt2, independentSource, partial)
      });
      const created: PipelineEntry = {
        layouts,
        ready: queue
          .run(
            () =>
              this.device.createComputePipelineAsync({
                label: `SunShadow/trans-refine/${key}`,
                layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
                compute: { module: mod, entryPoint: "main" }
              }),
            `SunShadow/trans-refine/${key}`,
            priority
          )
          .then((pipeline) => {
            created.pipeline = pipeline;
          })
          .catch((error: unknown) => {
            if (this.destroyed && error instanceof PipelineDeviceDestroyedError) {
              return;
            }
            throw error;
          })
      };
      this.transRefinePipelines.set(key, created);
      refineEntry = created;
    }

    return [coarseEntry, this.transResolvePipeline, refineEntry];
  }

  private ensureAlphaPipeline(kind: "partition" | "opaque" | "trans", stride: number, audit=false): PipelineEntry {
    const key = `inline-alpha/${kind}/${stride}/${Number(audit)}`;
    const existing = this.alphaPipelines.get(key);
    if (existing !== undefined) return existing;
    const module = this.device.createShaderModule({label: key,
      code: kind === "partition" ? sunShadowAlphaPartitionWgsl(stride / 4) : sunShadowInlineAlphaResolveWgsl(kind === "trans",audit)});
    const entry: PipelineEntry = {
      ready: PipelineCompilationQueue.forDevice(this.device)
        .run(
          () => this.device.createComputePipelineAsync({ label: key, layout: "auto", compute: { module, entryPoint: "main" } }),
          key
        )
        .then((p) => {
          entry.pipeline = p;
          entry.layouts =
            kind === "partition"
              ? [p.getBindGroupLayout(0)]
              : [p.getBindGroupLayout(0), p.getBindGroupLayout(1)];
        })
    };
    this.alphaPipelines.set(key,entry);
    return entry;
  }

  private ensureAlphaChunkArgs(chunks: number, stride: number): void {
    const bytes = chunks * 2 * stride;
    if (this.alphaChunkArgs !== null && this.alphaChunkArgs.size !== bytes) {
      this.releaseTracked(this.alphaChunkArgs);
      this.alphaChunkArgs = null;
      this.bindGroups.clear();
    }
    if (bytes > 0 && this.alphaChunkArgs === null) {
      this.alphaChunkArgs = this.trackBuffer(this.device.createBuffer({
        label:"SunShadow/exact alpha chunk arguments",size:bytes,
        usage:GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC
      }),"SunShadow/exact alpha chunk arguments");
    }
  }

  private ensureTemporalPipeline(
    transmissive: boolean,
    hasMovingInstances: boolean,
    priority = PipelineCompilationPriority.Normal,
    revertM2fEdge = false
  ): PipelineEntry {
    const key = `${Number(transmissive)}/${Number(hasMovingInstances)}/${Number(revertM2fEdge)}`;
    let entry = this.temporalPipelines.get(key);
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
    if (hasMovingInstances) {
      entries.push(
        { binding: 11, visibility: COMPUTE, texture: { sampleType: "uint" } },
        { binding: 12, visibility: COMPUTE, texture: { sampleType: "uint" } },
        { binding: 13, visibility: COMPUTE, buffer: { type: "read-only-storage" } }
      );
    }
    entries.push({ binding: 14, visibility: COMPUTE, buffer: { type: "storage" } });
    const layouts = [
      this.device.createBindGroupLayout({
        label: `SunShadow/temporal-g0/${key}`,
        entries
      })
    ] as const;
    const queue = PipelineCompilationQueue.forDevice(this.device);
    const mod = this.device.createShaderModule({
      label: `SunShadow/temporal/${key}`,
      code: sunShadowTemporalAccumWgsl(transmissive, hasMovingInstances, revertM2fEdge)
    });
    const created: PipelineEntry = {
      layouts,
      ready: queue
        .run(
          () =>
            this.device.createComputePipelineAsync({
              label: `SunShadow/temporal/${key}`,
              layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
              compute: { module: mod, entryPoint: "main" }
            }),
          `SunShadow/temporal/${key}`,
          priority
        )
        .then((pipeline) => {
          created.pipeline = pipeline;
        })
        .catch((error: unknown) => {
          if (this.destroyed && error instanceof PipelineDeviceDestroyedError) {
            return;
          }
          throw error;
        })
    };
    this.temporalPipelines.set(key, created);
    return created;
  }

  private ensureDilateAndPyrPipelines(
    transmissive = false,
    priority = PipelineCompilationPriority.Normal
  ): readonly [PipelineEntry, PipelineEntry, PipelineEntry] {
    const queue = PipelineCompilationQueue.forDevice(this.device);
    let dilateEntry = this.dilatePyr0Pipelines.get(transmissive);
    if (dilateEntry === undefined) {
      const entries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 2, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 4, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 5, visibility: COMPUTE, storageTexture: { access: "write-only", format: "rgba8unorm" } },
        { binding: 6, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 7, visibility: COMPUTE, buffer: { type: "storage" } },
        ...(transmissive
          ? [{ binding: 8, visibility: COMPUTE, buffer: { type: "read-only-storage" as const } }]
          : []),
        { binding: 9, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 10, visibility: COMPUTE, buffer: { type: "read-only-storage" } }
      ];
      const layouts = [
        this.device.createBindGroupLayout({
          label: `SunShadow/dilate-pyr0-g0/${Number(transmissive)}`,
          entries
        })
      ] as const;
      const mod = this.device.createShaderModule({
        label: `SunShadow/dilate-pyr0/${Number(transmissive)}`,
        code: sunShadowDilateAndPyr0Wgsl(transmissive)
      });
      const created: PipelineEntry = {
        layouts,
        ready: queue
          .run(
            () =>
              this.device.createComputePipelineAsync({
                label: `SunShadow/dilate-pyr0/${Number(transmissive)}`,
                layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
                compute: { module: mod, entryPoint: "main" }
              }),
            `SunShadow/dilate-pyr0/${Number(transmissive)}`,
            priority
          )
          .then((pipeline) => {
            created.pipeline = pipeline;
          })
          .catch((error: unknown) => {
            if (this.destroyed && error instanceof PipelineDeviceDestroyedError) {
              return;
            }
            throw error;
          })
      };
      this.dilatePyr0Pipelines.set(transmissive, created);
      dilateEntry = created;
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
          .catch((error: unknown) => {
            if (this.destroyed && error instanceof PipelineDeviceDestroyedError) {
              return;
            }
            throw error;
          })
      };
      this.pyrDownPipeline = created;
    }
    if (this.pyrDown12Pipeline === null) {
      const layouts = [
        this.device.createBindGroupLayout({
          label: "SunShadow/pyr-down-12-g0",
          entries: [
            { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 2, visibility: COMPUTE, buffer: { type: "storage" } },
            { binding: 3, visibility: COMPUTE, buffer: { type: "storage" } },
            { binding: 4, visibility: COMPUTE, buffer: { type: "read-only-storage" } }
          ]
        })
      ] as const;
      const mod = this.device.createShaderModule({
        label: "SunShadow/pyr-down-12",
        code: SUN_SHADOW_PYR_DOWN_12_WGSL
      });
      const created: PipelineEntry = {
        layouts,
        ready: queue
          .run(
            () =>
              this.device.createComputePipelineAsync({
                label: "SunShadow/pyr-down-12",
                layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
                compute: { module: mod, entryPoint: "main" }
              }),
            "SunShadow/pyr-down-12",
            priority
          )
          .then((pipeline) => {
            created.pipeline = pipeline;
          })
          .catch((error: unknown) => {
            if (this.destroyed && error instanceof PipelineDeviceDestroyedError) {
              return;
            }
            throw error;
          })
      };
      this.pyrDown12Pipeline = created;
    }
    return [dilateEntry, this.pyrDownPipeline, this.pyrDown12Pipeline];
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
      { binding: 10, visibility: COMPUTE, storageTexture: { access: "write-only", format: "rgba8unorm" } },
      { binding: 11, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 12, visibility: COMPUTE, buffer: { type: "read-only-storage" } }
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
        .catch((error: unknown) => {
          if (this.destroyed && error instanceof PipelineDeviceDestroyedError) {
            return;
          }
          throw error;
        })
    };
    this.sigmaPipelines.set(key, created);
    return created;
  }

  private canUseInlineCwbvh(): boolean {
    return (this.device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 13;
  }

  async preparePipelines(
    vsmFilter: VsmFilterMode = "stable-pcf",
    vsmActive = true,
    priority = PipelineCompilationPriority.Normal,
    transmissive = false
  ): Promise<void> {
    const mode: SunShadowClassifyMode = vsmActive && vsmFilter === "point" ? "point" : "smrt";
    const canCwbvh = this.canUseInlineCwbvh();
    const typedLanes=transmissive&&mode==="smrt";
    const [dilate, pyrDown, pyrDown12] = this.ensureDilateAndPyrPipelines(false, priority);
    const jobs: Promise<void>[] = [
      this.ensureClassifyPipeline(vsmFilter, vsmActive, mode, true, true, priority,false,false,typedLanes).ready,
      this.ensureClassifyPipeline(vsmFilter, vsmActive, mode, true, false, priority,false,false,typedLanes).ready,
      ...(canCwbvh
        ? [
            this.ensureCwbvhPipeline(
              false,
              true,
              false,
              false,
              priority,
              false,
              false,
              false,
              false,
              false,
              this.leanOpaqueTraversalEnabled,
              typedLanes
            ).ready,
            ...(mode === "smrt" && vsmActive ? [this.ensureDistanceHaloPipeline(false, priority, typedLanes).ready] : [])
          ]
        : []),
      this.ensureTemporalPipeline(false, false, priority).ready,
      this.ensureTemporalPipeline(false, true, priority).ready,
      dilate.ready,
      pyrDown.ready,
      pyrDown12.ready,
      this.ensureSigmaPipeline(false, true, priority).ready
    ];
    if (transmissive) {
      const [dilateTrans] = this.ensureDilateAndPyrPipelines(true, priority);
      jobs.push(
        ...(canCwbvh
          ? [this.ensureCwbvhPipeline(true, true, false, false, priority,false,false,false,false,false,false,typedLanes).ready]
          : []),
        this.ensureTemporalPipeline(true, false, priority).ready,
        this.ensureTemporalPipeline(true, true, priority).ready,
        dilateTrans.ready,
        this.ensureSigmaPipeline(true, true, priority).ready
      );
    }
    if (Boolean(vsmActive && mode === "smrt") && !captureAmortizationOff("revert.sun-smrt-primary")) {
      jobs.push(
        this.ensureClassifyPipeline(
          vsmFilter,
          true,
          mode,
          true,
          true,
          priority,
          false,
          false,
          typedLanes,
          true
        ).ready
      );
    }
    await Promise.all(jobs);
  }

  private ensureResources(width: number, height: number, transmissive: boolean,typedLanes:boolean): void {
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
          size: 48,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
        }),
        "SunShadow/tile indirect"
      );
      this.transRefineIndirectBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "SunShadow/trans refine indirect",
          size: 16,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
        }),
        "SunShadow/trans refine indirect"
      );
      this.sigmaIndirectBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "SunShadow/sigma indirect",
          size: 16,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
        }),
        "SunShadow/sigma indirect"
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
      this.dummyIdentity = this.trackTexture(
        this.device.createTexture({
          label: "SunShadow/dummy identity",
          size: [1, 1],
          format: NATIVE_TEMPORAL_IDENTITY_FORMAT,
          usage: GPUTextureUsage.TEXTURE_BINDING
        }),
        1,
        1,
        NATIVE_TEMPORAL_IDENTITY_FORMAT,
        "SunShadow/dummy identity"
      );
      this.dummyIdentityView = createNativeTextureView(this.dummyIdentity);
      this.dummyInstances = this.trackBuffer(
        this.device.createBuffer({
          label: "SunShadow/dummy instances",
          size: Math.max(256, GPU_INSTANCE_RECORD_STRIDE),
          usage: GPUBufferUsage.STORAGE
        }),
        "SunShadow/dummy instances"
      );
    }

    if (this.size[0] !== w || this.size[1] !== h || this.historyA === null) {
      this.releaseSizedResources();
      const pixels = w * h;
      const tilesX = Math.ceil(w / 8);
      const tilesY = Math.ceil(h / 8);
      this.maxActiveTiles = Math.max(1, tilesX * tilesY);
      const pixBytes = Math.max(16, pixels * 4);
      this.rawVisDistBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "SunShadow/raw vis-dist",
          size: pixBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
        }),
        "SunShadow/raw vis-dist"
      );
      this.tileFlagsBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "SunShadow/tile flags (3x)",
          size: Math.max(16, this.maxActiveTiles * 12),
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
        }),
        "SunShadow/tile flags (3x)"
      );
      this.tileEvidenceBuffer = this.trackBuffer(
        this.device.createBuffer({
          label: "SunShadow/tile evidence (16 B/tile)",
          size: Math.max(16, this.maxActiveTiles * SUN_SHADOW_TILE_EVIDENCE_BYTES),
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
        }),
        "SunShadow/tile evidence (16 B/tile)"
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
        this.device.createBuffer({ label: "SunShadow/SIGMA pyr1", size: Math.max(16, p1w * p1h * 4), usage: GPUBufferUsage.STORAGE }),
        "SunShadow/SIGMA pyr1"
      );
      this.pyr2 = this.trackBuffer(
        this.device.createBuffer({ label: "SunShadow/SIGMA pyr2", size: Math.max(16, p2w * p2h * 4), usage: GPUBufferUsage.STORAGE }),
        "SunShadow/SIGMA pyr2"
      );
      this.pyrDims = [p0w, p0h, p1w, p1h, p2w, p2h];
      this.device.queue.writeBuffer(this.pyr1DimsBuffer!, 0, new Uint32Array([p0w, p0h, p1w, p1h]));
      this.device.queue.writeBuffer(this.pyr2DimsBuffer!, 0, new Uint32Array([p1w, p1h, p2w, p2h]));
      this.size = [w, h];
      this.historyValid = false;
    }

    // The old two list payloads stay at their original offsets. Typed masks
    // are allocated only for the actual transmissive profile, zero added bytes
    // for ordinary nontransmissive scenes. Same sized frames reuse the owner.
    const activeBytes=sunShadowActiveTileBytes(this.maxActiveTiles,typedLanes);
    if(this.activeTilesBuffer===null||this.activeTilesBuffer.size!==activeBytes){
      this.releaseTracked(this.activeTilesBuffer);
      this.activeTilesBuffer=this.trackBuffer(this.device.createBuffer({
        label:"SunShadow/active tiles and typed lanes",size:activeBytes,
        usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC
      }),"SunShadow/active tiles and typed lanes");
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

    if (this.traceAuditEnabled||this.certPixelAuditEnabled) {
      const bytes=TRACE_AUDIT_BYTES+(this.certPixelAuditEnabled?width*height*SUN_CERT_PIXEL_AUDIT_STRIDE_WORDS*4:0);
      if(bytes>Math.min(this.device.limits.maxBufferSize,this.device.limits.maxStorageBufferBindingSize))
        throw new RangeError("Certificate pixel diagnostic exceeds device buffer limits");
      if (this.traceAuditBuffer === null||this.traceAuditBuffer.size!==bytes) {
        this.releaseTracked(this.traceAuditBuffer);
        this.traceAuditBuffer = this.trackBuffer(
          this.device.createBuffer({
            label: "SunShadow/trace audit",
            size:bytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
          }),
          "SunShadow/trace audit"
        );
      }
    } else if (this.traceAuditBuffer !== null) {
      this.releaseTracked(this.traceAuditBuffer);
      this.traceAuditBuffer = null;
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
    this.bindGroups.clear();
  }

  private releaseSizedResources(): void {
    this.releaseTracked(this.rawVisDistBuffer);
    this.releaseTracked(this.activeTilesBuffer);
    this.releaseTracked(this.tileFlagsBuffer);
    this.releaseTracked(this.tileEvidenceBuffer);
    this.releaseTracked(this.historyA);
    this.releaseTracked(this.historyB);
    this.releaseTracked(this.dilatedMeta);
    this.releaseTracked(this.pyr0);
    this.releaseTracked(this.pyr1);
    this.releaseTracked(this.pyr2);
    this.rawVisDistBuffer = null;
    this.activeTilesBuffer = null;
    this.tileFlagsBuffer = null;
    this.tileEvidenceBuffer = null;
    this.historyA = null;
    this.historyB = null;
    this.dilatedMeta = null;
    this.pyr0 = null;
    this.pyr1 = null;
    this.pyr2 = null;
    this.size = [0, 0];
    this.historyValid = false;
    this.prevUnjitteredVp = null;
    this.bindGroups.clear();
  }

  /** Releases all transient & persistent GPU memory immediately (`0 Pass / 0 B` when sun shadows off). */
  releaseResources(): void {
    this.releaseSizedResources();
    this.releaseTintResources();
    this.releaseTracked(this.paramsBuffer);
    this.releaseTracked(this.pyr1DimsBuffer);
    this.releaseTracked(this.pyr2DimsBuffer);
    this.releaseTracked(this.tileIndirectBuffer);
    this.releaseTracked(this.transRefineIndirectBuffer);
    this.releaseTracked(this.alphaChunkArgs);
    this.alphaChunkArgs = null;
    this.releaseTracked(this.sigmaIndirectBuffer);
    this.releaseTracked(this.traceAuditBuffer);
    this.releaseTracked(this.dummyCullAux);
    this.releaseTracked(this.dummySeedView);
    this.releaseTracked(this.dummyRt2);
    this.releaseTracked(this.dummyIdentity);
    this.releaseTracked(this.dummyInstances);
    this.paramsBuffer = null;
    this.pyr1DimsBuffer = null;
    this.pyr2DimsBuffer = null;
    this.tileIndirectBuffer = null;
    this.transRefineIndirectBuffer = null;
    this.sigmaIndirectBuffer = null;
    this.traceAuditBuffer = null;
    this.dummyCullAux = null;
    this.dummySeedView = null;
    this.dummyRt2 = null;
    this.dummyRt2View = null;
    this.dummyIdentity = null;
    this.dummyIdentityView = null;
    this.dummyInstances = null;
    this.prevSunDir = null;
    this.maxActiveTiles = 0;
    this.movingInstanceHold = 0;
    this.lastUseCwbvh = false;
  }

  resetHistory(): void {
    this.historyValid = false;
  }

  encode(command: GPUCommandContext, inputs: SunShadowEncodeInputs): boolean {
    this.lastTileCandidatePipeline=false;
    this.lastLeanOpaquePipeline=false;
    this.lastEncodedPrimarySmrt=false;
    const w = Math.max(1, inputs.width);
    const h = Math.max(1, inputs.height);
    const actualLimit = this.device.limits.maxComputeWorkgroupsPerDimension;
    const dispatchLimit = this.dispatchLimitForTesting ?? actualLimit;
    if (!Number.isSafeInteger(dispatchLimit) || dispatchLimit < 1 || dispatchLimit > actualLimit ||
        Math.ceil(w / 8) * Math.ceil(h / 8) > dispatchLimit * dispatchLimit * dispatchLimit) {
      throw new RangeError("SunShadow active tile grid exceeds complete indirect dispatch domain");
    }
    const classifyMode: SunShadowClassifyMode = inputs.vsmDebugActive
      ? "debug"
      : inputs.vsmActive && inputs.vsmFilter === "point"
        ? "point"
        : "smrt";
    const bypassSigma = classifyMode !== "smrt";
    const hasRt2 = inputs.deferredRt2View !== undefined && inputs.deferredRt2View !== null;
    const independentSource=hasRt2&&inputs.independentSourceLobes!=null;
    const shadowQuery = !bypassSigma && this.canUseInlineCwbvh() && inputs.shadowQuery?.shadowInlineReady ? inputs.shadowQuery : null;

    const risk = inputs.broadUncertainRisk;
    const primaryCandidate =
      classifyMode === "smrt" &&
      inputs.vsmActive &&
      inputs.vsmCullAux != null &&
      shadowQuery !== null &&
      risk != null &&
      risk.commandId === command.id &&
      risk.lease > 0 &&
      risk.size >= 80 &&
      !captureAmortizationOff("revert.sun-smrt-primary") &&
      !this.certPixelAuditEnabled &&
      !this.certAuditForceTrace &&
      (!shadowQuery.hasWindGeometry || shadowQuery.wpoAuxiliaryReady) &&
      (!inputs.hasGroundCover || inputs.nativeReceiverDepthTexture != null);
    const slen = Math.hypot(
      inputs.sunDirectionToLight[0],
      inputs.sunDirectionToLight[1],
      inputs.sunDirectionToLight[2]
    );
    const sNorm: readonly [number, number, number] =
      slen > 1e-6
        ? [
            inputs.sunDirectionToLight[0] / slen,
            inputs.sunDirectionToLight[1] / slen,
            inputs.sunDirectionToLight[2] / slen
          ]
        : [0, 1, 0];

    // Conservative frustum-vs-shadow-prism cull for transparent shadow casters:
    // Any receiver pixel p (p.y >= sceneMinY) whose ray p + t*s hits [bmin, bmax] satisfies
    // t <= min(50, (bmax.y - sceneMinY) / s.y) when s.y > 0.05, so all colored-glass shadow
    // receivers lie inside sweepBox = union(glassBox, glassBox - s * tMax) +/- penumbra pad.
    // Current receiver bounds are a demand receipt, NOT proof that the
    // asynchronous transmissive kernel/Native owner can serve this frame.
    // Keep demand independently so a cold pipeline cannot certify its cone clear.
    let transparentDemand=inputs.transparentCasterBounds!=null||
      (inputs.transparentCasterBounds===undefined&&inputs.shadowQuery?.hasTransparentShadowCasters===true);
    let transmissive = shadowQuery !== null && shadowQuery.hasTransparentShadowCasters;
    let transAabbMin: readonly [number, number, number] | null = null;
    let transAabbMax: readonly [number, number, number] | null = null;
    let transBoxesPadded:
      | { readonly min: readonly [number, number, number]; readonly max: readonly [number, number, number] }[]
      | undefined;
    if (inputs.transparentCasterBounds === null) {
      transmissive = primaryCandidate&&shadowQuery?.hasTransparentShadowCasters===true;
      transparentDemand=transmissive;
    } else if (transparentDemand && inputs.transparentCasterBounds !== undefined) {
      const tb = inputs.transparentCasterBounds;
      const pad = Math.max(0.5, 45.0 * inputs.tanSunAngularRadius);
      transAabbMin = [tb.min[0] - pad, tb.min[1] - pad, tb.min[2] - pad];
      transAabbMax = [tb.max[0] + pad, tb.max[1] + pad, tb.max[2] + pad];
      if (tb.boxes !== undefined && tb.boxes.length > 0) {
        const bPad = Math.max(0.18, 25.0 * inputs.tanSunAngularRadius);
        transBoxesPadded = clusterTransparentCasterBoxes(tb.boxes, bPad, SUN_SHADOW_V2_MAX_TRANS_BOXES);
      }
      const m = inputs.viewProjectionMatrix;
      if (m != null && m.length >= 16) {
        const tMax =
          sNorm[1] > 0.05
            ? Math.min(50.0, Math.max(0.5, (tb.max[1] - tb.sceneMinY) / sNorm[1]))
            : 50.0;
        const sMinX = Math.min(tb.min[0], tb.min[0] - sNorm[0] * tMax) - pad;
        const sMinY = Math.min(tb.min[1], tb.min[1] - sNorm[1] * tMax) - pad;
        const sMinZ = Math.min(tb.min[2], tb.min[2] - sNorm[2] * tMax) - pad;
        const sMaxX = Math.max(tb.max[0], tb.max[0] - sNorm[0] * tMax) + pad;
        const sMaxY = Math.max(tb.max[1], tb.max[1] - sNorm[1] * tMax) + pad;
        const sMaxZ = Math.max(tb.max[2], tb.max[2] - sNorm[2] * tMax) + pad;
        const r0x = m[0]!, r0y = m[4]!, r0z = m[8]!, r0w = m[12]!;
        const r1x = m[1]!, r1y = m[5]!, r1z = m[9]!, r1w = m[13]!;
        const r2x = m[2]!, r2y = m[6]!, r2z = m[10]!, r2w = m[14]!;
        const r3x = m[3]!, r3y = m[7]!, r3z = m[11]!, r3w = m[15]!;
        const outsidePlane = (a: number, b: number, c: number, d: number): boolean =>
          a * (a >= 0 ? sMaxX : sMinX) +
            b * (b >= 0 ? sMaxY : sMinY) +
            c * (c >= 0 ? sMaxZ : sMinZ) +
            d <
          0;
        if (
          outsidePlane(r3x + r0x, r3y + r0y, r3z + r0z, r3w + r0w) ||
          outsidePlane(r3x - r0x, r3y - r0y, r3z - r0z, r3w - r0w) ||
          outsidePlane(r3x + r1x, r3y + r1y, r3z + r1z, r3w + r1w) ||
          outsidePlane(r3x - r1x, r3y - r1y, r3z - r1z, r3w - r1w) ||
          outsidePlane(r2x, r2y, r2z, r2w) ||
          outsidePlane(r3x - r2x, r3y - r2y, r3z - r2z, r3w - r2w)
        ) {
          transmissive = false;transparentDemand=false;
        }
      }
    }

    const revertContactDecouple = captureAmortizationOff("revert.m2-sun-contact-decouple");
    const revertTemporalReproj = captureAmortizationOff("revert.m2-sun-temporal-reproj");
    const revertM2fEdge = captureAmortizationOff("revert.m2f-sun-shadow-edge");
    const hasDynamicReproj =
      !revertTemporalReproj &&
      inputs.currentIdentityTexture !== undefined &&
      inputs.currentIdentityTexture !== null &&
      inputs.previousIdentityTexture !== undefined &&
      inputs.previousIdentityTexture !== null &&
      inputs.sourceInstancesBuffer !== undefined &&
      inputs.sourceInstancesBuffer !== null;
    this.movingBoundsSlot = (this.movingBoundsSlot + 1) % this.movingBoundsRing.length;
    if (inputs.hasMovingInstances === true) {
      this.movingInstanceHold = 3;
      if (inputs.movingCasterBounds != null) {
        this.movingBoundsRing[this.movingBoundsSlot] = inputs.movingCasterBounds;
      } else {
        this.movingBoundsRing[this.movingBoundsSlot] = null;
        this.movingUnboundedHold = 3;
      }
    } else {
      this.movingBoundsRing[this.movingBoundsSlot] = null;
      if (this.movingInstanceHold > 0) {
        this.movingInstanceHold--;
      }
    }
    if (this.movingUnboundedHold > 0 && inputs.hasMovingInstances !== true) {
      this.movingUnboundedHold--;
    } else if (this.movingUnboundedHold > 0 && inputs.movingCasterBounds != null) {
      this.movingUnboundedHold--;
    }
    const instancesMoving = this.movingInstanceHold > 0;
    // Receiver identity must be checked on camera motion too. Reuse the
    // already-warmed identity/motion variant; the rigid affine branch remains
    // gated by actual moving instances. Static camera retains the lean PSO.
    const currVp = inputs.unjitteredViewProjMatrix ?? null;
    let cameraBitIdentical = false;
    if (this.historyValid && currVp != null && currVp.length >= 16 && this.prevUnjitteredVp !== null) {
      cameraBitIdentical = true;
      for (let i = 0; i < 16; i++) {
        if (Math.abs(currVp[i]! - this.prevUnjitteredVp[i]!) > 1e-6) {
          cameraBitIdentical = false;
          break;
        }
      }
    }
    const hasMovingInstances = hasDynamicReproj && (instancesMoving || (this.historyValid && !cameraBitIdentical));
    let movingAabbMin: readonly [number, number, number] | null = null;
    let movingAabbMax: readonly [number, number, number] | null = null;
    let movingBoxesPadded:
      | { readonly min: readonly [number, number, number]; readonly max: readonly [number, number, number] }[]
      | undefined;
    if (instancesMoving && this.movingUnboundedHold === 0) {
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      const bySlot = new Map<number, [number, number, number, number, number, number]>();
      let allHaveBoxes = true;
      for (let i = 0; i < this.movingBoundsRing.length; i++) {
        const b = this.movingBoundsRing[i];
        if (b == null) continue;
        if (b.min[0] < minX) minX = b.min[0];
        if (b.min[1] < minY) minY = b.min[1];
        if (b.min[2] < minZ) minZ = b.min[2];
        if (b.max[0] > maxX) maxX = b.max[0];
        if (b.max[1] > maxY) maxY = b.max[1];
        if (b.max[2] > maxZ) maxZ = b.max[2];
        if (allHaveBoxes) {
          if (b.boxes === undefined || b.boxes.length === 0) {
            allHaveBoxes = false;
          } else {
            for (const sub of b.boxes) {
              const cur = bySlot.get(sub.slot);
              if (cur === undefined) {
                if (bySlot.size >= 8) {
                  allHaveBoxes = false;
                  break;
                }
                bySlot.set(sub.slot, [sub.min[0], sub.min[1], sub.min[2], sub.max[0], sub.max[1], sub.max[2]]);
              } else {
                if (sub.min[0] < cur[0]) cur[0] = sub.min[0];
                if (sub.min[1] < cur[1]) cur[1] = sub.min[1];
                if (sub.min[2] < cur[2]) cur[2] = sub.min[2];
                if (sub.max[0] > cur[3]) cur[3] = sub.max[0];
                if (sub.max[1] > cur[4]) cur[4] = sub.max[1];
                if (sub.max[2] > cur[5]) cur[5] = sub.max[2];
              }
            }
          }
        }
      }
      if (minX <= maxX) {
        // Physical solar-disk cone padding bounded by caster height above sceneMinY (avoids over-inflating indoor moving AABBs by 45 m!).
        const sceneMinY = inputs.transparentCasterBounds?.sceneMinY;
        const maxCasterShadowM =
          sNorm[1] > 0.08 && sceneMinY !== undefined
            ? Math.min(45.0, Math.max(1.5, (maxY - sceneMinY) / sNorm[1]))
            : 45.0;
        const pad = Math.max(0.14, maxCasterShadowM * inputs.tanSunAngularRadius + 0.08);
        movingAabbMin = [minX - pad, minY - pad, minZ - pad];
        movingAabbMax = [maxX + pad, maxY + pad, maxZ + pad];
        if (allHaveBoxes && bySlot.size > 0 && bySlot.size <= 8) {
          movingBoxesPadded = [];
          for (const cur of bySlot.values()) {
            const subShadowM =
              sNorm[1] > 0.08 && sceneMinY !== undefined
                ? Math.min(45.0, Math.max(1.5, (cur[4] - sceneMinY) / sNorm[1]))
                : maxCasterShadowM;
            const subPad = Math.max(0.12, subShadowM * inputs.tanSunAngularRadius + 0.06);
            movingBoxesPadded.push({
              min: [cur[0] - subPad, cur[1] - subPad, cur[2] - subPad] as const,
              max: [cur[3] + subPad, cur[4] + subPad, cur[5] + subPad] as const
            });
          }
        }
      }
    }
    const movingBounded = movingAabbMin !== null && movingAabbMax !== null;
    const hasAlphaOmm = shadowQuery !== null && shadowQuery.hasAlphaOmmShadowCasters;
    const hasAlphaTested = shadowQuery !== null && shadowQuery.hasAlphaTestedShadowCasters;
    const hasUnbackedAlpha = shadowQuery !== null && shadowQuery.hasUnbackedAlphaTestedShadowCasters;

    // R2.11: Resolve Stage-2 CWBVH-8 pipeline readiness BEFORE computing `needFarSmrt`!
    // When an on-demand variant (e.g. first `hasAlphaOmm=true` scene) is compiling asynchronously,
    // `useCwbvh` is false -> `needFarSmrt` activates real VSM SMRT fallback instead of dropping shadows
    // to 1.0, and the `useCwbvh` transition resets temporal history so bootstrap frames never bleed in.
    const auditActive = this.traceAuditEnabled||this.certPixelAuditEnabled;
    // A scene without active MASK never allocates the continuation batch or binds
    // its scratch. When coverage is warming up the real inline path retains its
    // pending marker rather than silently using absent OMM as clear.
    const alphaSource = hasAlphaTested && (this.device.limits.maxStorageBuffersPerShaderStage >= 16)
      ? shadowQuery!.resolveInlineShadowAlpha(command, this.alphaBatchLanesForTesting ?? Math.ceil(w/8) * Math.ceil(h/8) * 64)
      : null;
    const alphaStride = Math.max(32, this.device.limits.minUniformBufferOffsetAlignment);
    const transNeedsAlphaBatch = !primaryCandidate || this.certAuditForceTrace || this.alphaBatchLanesForTesting !== null;
    const alphaPartitionEntry = alphaSource !== null ? this.ensureAlphaPipeline("partition",alphaStride) : null;
    const alphaOpaqueResolveEntry = alphaSource !== null ? this.ensureAlphaPipeline("opaque",alphaStride,auditActive) : null;
    const alphaTransResolveEntry = alphaSource !== null && transmissive && transNeedsAlphaBatch ? this.ensureAlphaPipeline("trans",alphaStride,auditActive) : null;
    const alphaReady = alphaSource !== null && alphaPartitionEntry?.pipeline !== undefined &&
      alphaOpaqueResolveEntry?.pipeline !== undefined && (!transmissive || !transNeedsAlphaBatch || alphaTransResolveEntry?.pipeline !== undefined);
    const queryWpo=shadowQuery?.hasWindGeometry===true, queryPartial=shadowQuery?.hasMissingSubtrees===true;
    // Route by immutable actual sampled-ray admission even while the complex
    // pipeline is cold. Pending transmission stays pending; never use the lean
    // opaque variant to complete a lane whose actual sample may enter glass.
    const typedLanes=transparentDemand&&classifyMode==="smrt";
    const exactOpaqueEntry = alphaReady ? this.ensureCwbvhPipeline(false,hasRt2,hasAlphaOmm,auditActive,PipelineCompilationPriority.Normal,true,independentSource,false,queryWpo,queryPartial,false,typedLanes) : null;
    const exactTransEntry = alphaReady && transmissive && transNeedsAlphaBatch ? this.ensureCwbvhPipeline(true,hasRt2,hasAlphaOmm,auditActive,PipelineCompilationPriority.Normal,true,independentSource,false,queryWpo,queryPartial,false,typedLanes) : null;
    const useAlphaBatch = alphaReady && exactOpaqueEntry?.pipeline !== undefined &&
      (!transmissive || !transNeedsAlphaBatch || exactTransEntry?.pipeline !== undefined);
    const transUsesAlphaBatch = useAlphaBatch && transNeedsAlphaBatch;
    const classicOpaqueEntry=shadowQuery!==null?this.ensureCwbvhPipeline(false,hasRt2,hasAlphaOmm,auditActive,PipelineCompilationPriority.Normal,false,independentSource,false,queryWpo,queryPartial,false,typedLanes):null;
    // Same exact shadow source, no change to ray direction/sampling/tap or pending.
    // During async preparation keep the original ready native query, never a lower-quality substitute.
    const cooperativeOpaqueEntry=!primaryCandidate&&this.tileCandidateTraversalEnabled&&shadowQuery!==null&&!hasAlphaTested&&!queryWpo
      ?this.ensureCwbvhPipeline(false,hasRt2,hasAlphaOmm,auditActive,PipelineCompilationPriority.Normal,false,independentSource,true,queryWpo,queryPartial,false,typedLanes):null;
    const leanOpaqueEntry=this.leanOpaqueTraversalEnabled&&shadowQuery!==null&&!queryWpo&&!hasAlphaTested&&!queryPartial
      ?this.ensureCwbvhPipeline(false,hasRt2,hasAlphaOmm,auditActive,PipelineCompilationPriority.Normal,false,independentSource,false,false,queryPartial,true,typedLanes):null;
    const cwbvhOpaqueEntry=useAlphaBatch?exactOpaqueEntry:leanOpaqueEntry?.pipeline!==undefined?leanOpaqueEntry:cooperativeOpaqueEntry?.pipeline!==undefined?cooperativeOpaqueEntry:classicOpaqueEntry;
    const cwbvhTransEntry = transUsesAlphaBatch ? exactTransEntry :
      shadowQuery !== null && transmissive ? this.ensureCwbvhPipeline(true, hasRt2, hasAlphaOmm, auditActive,PipelineCompilationPriority.Normal,false,independentSource,false,queryWpo,queryPartial,false,typedLanes) : null;
    const useCwbvh = shadowQuery !== null && cwbvhOpaqueEntry?.pipeline !== undefined;
    const useTransCwbvh = useCwbvh && transmissive && cwbvhTransEntry?.pipeline !== undefined;
    const useTint = transmissive && useTransCwbvh;
    const primarySmrt=primaryCandidate&&useCwbvh&&(!transparentDemand||useTransCwbvh);
    const primaryReceiverDepth=primarySmrt&&inputs.hasGroundCover===true&&inputs.nativeReceiverDepthTexture!=null;
    if(primarySmrt!==this.lastPrimarySmrt){this.historyValid=false;this.lastPrimarySmrt=primarySmrt;}
    if (useCwbvh !== this.lastUseCwbvh) {
      this.historyValid = false;
      this.lastUseCwbvh = useCwbvh;
    }

    const handoffStartM = SUN_SHADOW_V2_DEFAULT_HANDOFF_START_M;
    const handoffEndM = SUN_SHADOW_V2_DEFAULT_HANDOFF_END_M;
    const needFarSmrt =
      primarySmrt ||
      inputs.wpoActive ||
      hasUnbackedAlpha ||
      !useCwbvh ||
      (inputs.maxVisibleReceiverDistM ?? Infinity) >= handoffStartM;

    if (inputs.temporalReset) {
      this.historyValid = false;
    }

    // Physical sun-motion temporal response: when the sun rotates by deltaTheta per frame,
    // a shadow edge at distance d moves by d * deltaTheta; scaling N_eff inversely with
    // (deltaTheta / tanSunAngularRadius) keeps dynamic sweeping sun shadows lag-free while
    // retaining full 8-frame accumulation when the sun is stationary.
    let dynamicMaxNeff = SUN_SHADOW_V2_MAX_NEFF;
    if (!revertTemporalReproj && this.historyValid && this.prevSunDir !== null) {
      const cosDelta = Math.max(
        -1,
        Math.min(
          1,
          sNorm[0] * this.prevSunDir[0] + sNorm[1] * this.prevSunDir[1] + sNorm[2] * this.prevSunDir[2]
        )
      );
      const sunAngleDelta = Math.acos(cosDelta);
      const sunShiftFrac = sunAngleDelta / Math.max(inputs.tanSunAngularRadius, 0.001);
      if (sunShiftFrac > 0.04) {
        // At >= 0.40 solar half-angles/frame, snap immediately to N_eff = 1.0 (0-frame lag on sweeping
        // sun shadow edges); smoothly tighten between 0.04 and 0.40 while keeping stationary sun at N_eff = 8.
        dynamicMaxNeff =
          sunShiftFrac >= 0.4
            ? 1.0
            : Math.max(1.0, Math.min(SUN_SHADOW_V2_MAX_NEFF, 1.0 + 0.35 / sunShiftFrac));
      }
    }

    // When rigid shadow casters move without tight bounds, force global N_eff = 1.0 so stale shadows
    // invalidate immediately; when tight movingCasterBounds exist, TemporalAccum localizes N_eff = 1.0
    // strictly to pixels intersecting the moving caster shadow cone.
    if (!revertM2fEdge && this.movingInstanceHold > 0 && !movingBounded) {
      dynamicMaxNeff = 1.0;
    }

    const classifyEntry = this.ensureClassifyPipeline(
      inputs.vsmFilter,
      inputs.vsmActive,
      classifyMode,
      hasRt2,
      needFarSmrt,PipelineCompilationPriority.Normal,this.certPixelAuditEnabled&&classifyMode==="smrt",independentSource,typedLanes,primarySmrt,primaryReceiverDepth
    );
    const haloEntry =
      !primarySmrt &&
      classifyMode === "smrt" &&
      inputs.vsmActive &&
      useCwbvh &&
      !this.certAuditForceTrace &&
      !this.disableTileEvidence
        ? this.ensureDistanceHaloPipeline(this.certPixelAuditEnabled, PipelineCompilationPriority.Normal, typedLanes)
        : null;
    const temporalEntry = !bypassSigma
      ? this.ensureTemporalPipeline(useTint, hasMovingInstances, PipelineCompilationPriority.Normal, revertM2fEdge)
      : null;
    const [dilateEntry, pyrDownEntry, pyrDown12Entry] = !bypassSigma
      ? this.ensureDilateAndPyrPipelines(useTint)
      : [null, null, null];
    const sigmaEntry = !bypassSigma ? this.ensureSigmaPipeline(useTint, hasRt2) : null;

    if (
      classifyEntry.pipeline === undefined ||
      (haloEntry!==null&&haloEntry.pipeline===undefined)||
      (!bypassSigma &&
        (temporalEntry?.pipeline === undefined ||
          dilateEntry?.pipeline === undefined ||
          pyrDownEntry?.pipeline === undefined ||
          sigmaEntry?.pipeline === undefined))
    ) {
      return false;
    }

    this.ensureResources(w, h, useTint,typedLanes);
    const singleAlphaChunk =
      useAlphaBatch &&
      primarySmrt &&
      this.alphaBatchLanesForTesting === null &&
      alphaSource!.batch.capacity >= 65536;
    const alphaChunks = useAlphaBatch
      ? (singleAlphaChunk ? 1 : Math.ceil(this.maxActiveTiles / (alphaSource!.batch.capacity / 64)))
      : 0;
    const alphaTilesPerBatch = useAlphaBatch
      ? (singleAlphaChunk ? this.maxActiveTiles : alphaSource!.batch.capacity / 64)
      : 0;
    this.ensureAlphaChunkArgs(alphaChunks, alphaStride);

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

    const staticCamera =
      this.historyValid && cameraBitIdentical &&
      !hasMovingInstances &&
      dynamicMaxNeff >= SUN_SHADOW_V2_MAX_NEFF - 0.01 &&
      inputs.temporalSeedView !== undefined &&
      inputs.temporalSeedView !== null;
    const opticsChangedNow =
      useTint &&
      shadowQuery !== null &&
      this.prevShadowOpticsEpoch !== null &&
      shadowQuery.shadowOpticsEpoch !== this.prevShadowOpticsEpoch;
    const canTrackStaticHold =
      staticCamera &&
      !opticsChangedNow &&
      !bypassSigma &&
      !this.certAuditForceTrace &&
      !this.disableTileEvidence &&
      !this.disableHardHistoryForAudit &&
      !(inputs.wpoActive && inputs.wpoTicked !== false);
    const staticUniformHold = canTrackStaticHold && this.staticStableFrames >= 3;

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
        // Actual deformed query supersedes the historical rest-pose union.
        // Keep wind temporal invalidation independent of the source route.
        wpoActive: inputs.wpoActive&&(shadowQuery===null||queryWpo)&&!(useCwbvh&&queryWpo&&shadowQuery!.wpoAuxiliaryReady),
        wpoDisableDistanceM: inputs.wpoDisableDistanceM,
        contactEnabled: inputs.contactEnabled,
        contactThicknessM: inputs.contactThicknessM,
        contactMaxDistM: revertContactDecouple
          ? SUN_SHADOW_V2_DEFAULT_CWBVH_START_M
          : SUN_SHADOW_V2_DEFAULT_CONTACT_MAX_DIST_M,
        cwbvhStartM: SUN_SHADOW_V2_DEFAULT_CWBVH_START_M,
        handoffStartM,
        handoffEndM,
        maxNeff: dynamicMaxNeff,
        hasTransparent:transparentDemand,
        transparentPending:transparentDemand&&!useTint,
        opticsChanged: opticsChangedNow,
        bypassSigma,
        hasRt2: inputs.deferredRt2View !== undefined && inputs.deferredRt2View !== null,
        temporalValid: this.historyValid && inputs.temporalSeedView !== undefined && inputs.temporalSeedView !== null,
        vsmActive: inputs.vsmActive,
        hasCullAux: inputs.vsmCullAux !== undefined && inputs.vsmCullAux !== null,
        hasPrevDepth,
        hasDynamicReproj,
        hasGroundCover: inputs.hasGroundCover === true,
        hasMovingInstances: instancesMoving,
        staticCamera,
        historyPing: prevIdx,
        revertM2fEdge,
        jitterDeltaPx,
        transparentAabbMin: transparentDemand ? transAabbMin : null,
        transparentAabbMax: transparentDemand ? transAabbMax : null,
        transparentBoxes: transparentDemand ? transBoxesPadded : undefined,
        movingAabbMin: movingBounded ? movingAabbMin : null,
        movingAabbMax: movingBounded ? movingAabbMax : null,
        movingBoxes: movingBounded ? movingBoxesPadded : undefined,
        hasAlphaTested,
        hasUnbackedAlpha,
        certAuditForceTrace: this.certAuditForceTrace,
        disableTileEvidence: this.disableTileEvidence,
        disableHardHistoryForAudit: this.disableHardHistoryForAudit,
        staticUniformHold,
        alphaTilesPerBatch,
        primarySmrtLease:primarySmrt?risk!.lease:0,
        dispatchLimit
      },
      this.paramsData
    );

    // Upload params & reset indirect tile counters BEFORE opening compute passes (WebGPU rule).
    command.writeBuffer(this.paramsBuffer!, 0, this.paramsData, 0, SUN_SHADOW_V2_PARAMS_BYTES);
    command.writeBuffer(this.activeTilesBuffer!, 0, ACTIVE_TILE_HEADER_RESET.buffer, 0, ACTIVE_TILE_HEADER_RESET.byteLength);
    command.writeBuffer(this.tileIndirectBuffer!, 0, TILE_INDIRECT_RESET.buffer, 0, TILE_INDIRECT_RESET.byteLength);
    command.writeBuffer(this.transRefineIndirectBuffer!, 0, SINGLE_INDIRECT_RESET.buffer, 0, SINGLE_INDIRECT_RESET.byteLength);
    command.writeBuffer(this.sigmaIndirectBuffer!, 0, SINGLE_INDIRECT_RESET.buffer, 0, SINGLE_INDIRECT_RESET.byteLength);
    if (auditActive && this.traceAuditBuffer !== null) {
      command.clearBuffer(this.traceAuditBuffer);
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
      ...(independentSource ? [{binding:12,resource:inputs.independentSourceLobes!}] : []),
      { binding: 2, resource: contactDepthView },
      { binding: 3, resource: { buffer: this.paramsBuffer! } },
      ...(inputs.vsmActive && classifyMode === "smrt"
        ? [{ binding: 4, resource: { buffer: inputs.vsmCullAux ?? this.dummyCullAux! } }]
        : []),
      { binding: 5, resource: { buffer: this.rawVisDistBuffer! } },
      ...(classifyMode === "smrt"
        ? [
            { binding: 6, resource: { buffer: this.activeTilesBuffer! } },
            { binding: 7, resource: { buffer: this.tileIndirectBuffer! } },
            { binding: 9, resource: { buffer: this.tileFlagsBuffer! } },
            { binding: 10, resource: { buffer: this.tileEvidenceBuffer! } },
            ...(this.certPixelAuditEnabled?[{binding:11,resource:{buffer:this.traceAuditBuffer!}}]:[]),
            ...(primarySmrt?[{binding:13,resource:{buffer:risk!.buffer,size:risk!.size}}]:[]),
            ...(primaryReceiverDepth?[{binding:14,resource:createNativeTextureView(inputs.nativeReceiverDepthTexture!)}]:[])
          ]
        : [{ binding: 8, resource: outView }])
    ];
    const classifyG0 = this.bindGroups.create(this.device, {
      label: "SunShadow/classify-g0",
      layout: classifyEntry.layouts![0]!,
      entries: classifyG0Entries
    });
    const classifyG1 = this.bindGroups.create(this.device, {
      label: "SunShadow/classify-g1",
      layout: classifyEntry.layouts![1]!,
      entries: g1Entries
    });

    const adaptiveTransEligible =
      primarySmrt &&
      useTransCwbvh &&
      !transUsesAlphaBatch &&
      !auditActive &&
      !this.certAuditForceTrace;
    const adaptiveTransEntries = adaptiveTransEligible
      ? this.ensureAdaptiveTransPipelines(hasRt2, independentSource, queryWpo, queryPartial)
      : null;
    const useAdaptiveTrans =
      adaptiveTransEntries !== null &&
      adaptiveTransEntries[0].pipeline !== undefined &&
      adaptiveTransEntries[1].pipeline !== undefined &&
      adaptiveTransEntries[2].pipeline !== undefined;

    const cwbvhOpaqueG1 =
      useCwbvh && shadowQuery !== null
        ? shadowQuery.encodeInlineShadowGroup(command, cwbvhOpaqueEntry!.layouts![1]!)
        : null;
    const cwbvhTransG1 =
      useTransCwbvh && shadowQuery !== null
        ? shadowQuery.encodeInlineShadowGroup(command, cwbvhTransEntry!.layouts![1]!)
        : null;
    const transCoarseG1 =
      useAdaptiveTrans && shadowQuery !== null
        ? shadowQuery.encodeInlineShadowGroup(command, adaptiveTransEntries[0].layouts![1]!)
        : null;
    const transRefineG1 =
      useAdaptiveTrans && shadowQuery !== null
        ? shadowQuery.encodeInlineShadowGroup(command, adaptiveTransEntries[2].layouts![1]!)
        : null;
    // R2.12: Stage 2 transmissive writes all 64 in-bounds pixels of every (cb_mask & 2) tile and
    // TemporalAccum gates raw_tint reads on that bit, so normal frames skip the 3.7 MB full-screen clear.
    if (useTint && this.rawTint !== null && cwbvhTransG1 === null) {
      command.clearBuffer(this.rawTint);
    }

    // Stage 1: Classify + 0-25 cm groundCoverDepth Pre-March + VSM 2.0 SMRT.
    const pass1 = beginNativeComputePass(command, SCOPE_SUN_SHADOW_CLASSIFY, {
      label: "SunShadow/classify & pre-march"
    });
    pass1.setPipeline(classifyEntry.pipeline);
    pass1.setBindGroup(0, classifyG0);
    pass1.setBindGroup(1, classifyG1);
    pass1.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
    this.lastEncodedPrimarySmrt=primarySmrt;
    if(haloEntry!==null){
      const haloGroup=this.bindGroups.create(this.device,{label:"SunShadow/distance-halo-g0",layout:haloEntry.layouts![0]!,entries:[
        {binding:0,resource:{buffer:this.paramsBuffer!}},
        {binding:1,resource:{buffer:this.rawVisDistBuffer!}},
        {binding:2,resource:{buffer:this.tileFlagsBuffer!}},
        {binding:3,resource:{buffer:this.activeTilesBuffer!}},
        {binding:4,resource:{buffer:this.tileIndirectBuffer!}},
        {binding:5,resource:{buffer:this.tileEvidenceBuffer!}},
        ...(this.certPixelAuditEnabled?[{binding:6,resource:{buffer:this.traceAuditBuffer!}}]:[])
      ]});
      pass1.setPipeline(haloEntry.pipeline!);pass1.setBindGroup(0,haloGroup);
      pass1.dispatchWorkgroups(Math.ceil(w/8),Math.ceil(h/8));
    }
    pass1.end();

    if (bypassSigma) {
      this.historyValid = false;
      return true;
    }

    // Stage 2: Indirect Merged-CWBVH-8 uncertain 8x8 tile sun trace (R2.11 unified 1-SPP: opaque + transmissive).
    if (useAlphaBatch) alphaSource!.coverage.materials.resetGatedDispatchArgs(command);
    const alphaOpaqueAnyHitFrontier = useAlphaBatch ? alphaSource!.batch.prepareAnyHitFrontier(command, shadowQuery!) : false;
    if (useCwbvh && cwbvhOpaqueG1 !== null) {
      const cwbvhBaseG0Entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: inputs.settings } },
        ...(hasRt2 ? [{ binding: 1, resource: rt2View }] : []),
        ...(independentSource ? [{binding:12,resource:inputs.independentSourceLobes!}] : []),
        { binding: 2, resource: contactDepthView },
        { binding: 3, resource: { buffer: this.paramsBuffer! } },
        { binding: 4, resource: { buffer: this.activeTilesBuffer! } },
        { binding: 5, resource: { buffer: this.rawVisDistBuffer! } },
        ...(auditActive && this.traceAuditBuffer !== null
          ? [{ binding: 7, resource: { buffer: this.traceAuditBuffer } }]
          : [])
      ];
      const source = useAlphaBatch ? alphaSource! : null;
      const batch = source?.batch;
      const alphaBindings: GPUBindGroupEntry[] = batch !== undefined ? [
        {binding:8,resource:{buffer:batch.requests}},
        {binding:9,resource:{buffer:batch.args}},
        {binding:10,resource:{buffer:this.alphaChunkArgs!,size:16}}
      ] : [];
      const cwbvhOpaqueG0 = this.bindGroups.create(this.device, {
        label: "SunShadow/cwbvh8-opaque-g0",
        layout: cwbvhOpaqueEntry!.layouts![0]!,
        entries: [...cwbvhBaseG0Entries,...alphaBindings]
      });
      const cwbvhTransG0 = useTransCwbvh && cwbvhTransG1 !== null ? this.bindGroups.create(this.device, {
        label:"SunShadow/cwbvh8-trans-g0",
        layout:cwbvhTransEntry!.layouts![0]!,
        entries:[...cwbvhBaseG0Entries,{binding:6,resource:{buffer:this.rawTint!}},...(transUsesAlphaBatch ? alphaBindings : [])]
      }) : null;
      const encodeAdaptiveTrans = (pass: GPUComputePassEncoder): boolean => {
        if (!useAdaptiveTrans || transCoarseG1 === null || transRefineG1 === null) {
          return false;
        }
        const [coarseEntry, resolveEntry, refineEntry] = adaptiveTransEntries;
        const coarseG0 = this.bindGroups.create(this.device, {
          label: "SunShadow/trans-coarse-g0",
          layout: coarseEntry.layouts![0]!,
          entries: [
            { binding: 0, resource: { buffer: inputs.settings } },
            ...(hasRt2 ? [{ binding: 1, resource: rt2View }] : []),
            ...(independentSource && hasRt2 ? [{ binding: 12, resource: inputs.independentSourceLobes! }] : []),
            { binding: 2, resource: contactDepthView },
            { binding: 3, resource: { buffer: this.paramsBuffer! } },
            { binding: 4, resource: { buffer: this.activeTilesBuffer! } },
            { binding: 5, resource: { buffer: this.rawVisDistBuffer! } },
            { binding: 6, resource: { buffer: this.rawTint! } },
            { binding: 7, resource: { buffer: this.pyr0! } }
          ]
        });
        const resolveG0 = this.bindGroups.create(this.device, {
          label: "SunShadow/trans-resolve-g0",
          layout: resolveEntry.layouts![0]!,
          entries: [
            { binding: 0, resource: { buffer: inputs.settings } },
            { binding: 1, resource: contactDepthView },
            { binding: 2, resource: { buffer: this.paramsBuffer! } },
            { binding: 3, resource: { buffer: this.activeTilesBuffer! } },
            { binding: 4, resource: { buffer: this.tileFlagsBuffer! } },
            { binding: 5, resource: { buffer: this.pyr0! } },
            { binding: 6, resource: { buffer: this.rawVisDistBuffer! } },
            { binding: 7, resource: { buffer: this.rawTint! } },
            { binding: 8, resource: { buffer: this.dilatedMeta! } },
            { binding: 9, resource: { buffer: this.transRefineIndirectBuffer! } }
          ]
        });
        const refineG0 = this.bindGroups.create(this.device, {
          label: "SunShadow/trans-refine-g0",
          layout: refineEntry.layouts![0]!,
          entries: [
            { binding: 0, resource: { buffer: inputs.settings } },
            ...(hasRt2 ? [{ binding: 1, resource: rt2View }] : []),
            ...(independentSource && hasRt2 ? [{ binding: 12, resource: inputs.independentSourceLobes! }] : []),
            { binding: 2, resource: contactDepthView },
            { binding: 3, resource: { buffer: this.paramsBuffer! } },
            { binding: 4, resource: { buffer: this.dilatedMeta! } },
            { binding: 5, resource: { buffer: this.rawVisDistBuffer! } },
            { binding: 6, resource: { buffer: this.rawTint! } },
            { binding: 7, resource: { buffer: this.transRefineIndirectBuffer! } }
          ]
        });
        pass.setPipeline(coarseEntry.pipeline!);
        pass.setBindGroup(0, coarseG0);
        pass.setBindGroup(1, transCoarseG1);
        pass.dispatchWorkgroupsIndirect(this.tileIndirectBuffer!, 32);

        pass.setPipeline(resolveEntry.pipeline!);
        pass.setBindGroup(0, resolveG0);
        pass.dispatchWorkgroupsIndirect(this.tileIndirectBuffer!, 16);

        pass.setPipeline(refineEntry.pipeline!);
        pass.setBindGroup(0, refineG0);
        pass.setBindGroup(1, transRefineG1);
        pass.dispatchWorkgroupsIndirect(this.transRefineIndirectBuffer!, 0);
        return true;
      };
      const pass2 = beginNativeComputePass(command, SCOPE_SUN_SHADOW_CWBVH8, {
        label: "SunShadow/CWBVH-8 active tiles"
      });
      if (batch === undefined || source === null) {
        this.lastTileCandidatePipeline=cwbvhOpaqueEntry===cooperativeOpaqueEntry;
        this.lastLeanOpaquePipeline=cwbvhOpaqueEntry===leanOpaqueEntry;
        pass2.setPipeline(cwbvhOpaqueEntry!.pipeline!);
        pass2.setBindGroup(0,cwbvhOpaqueG0);
        pass2.setBindGroup(1,cwbvhOpaqueG1);
        pass2.dispatchWorkgroupsIndirect(this.tileIndirectBuffer!,0);
        if (cwbvhTransG0 !== null && cwbvhTransG1 !== null) {
          if (!encodeAdaptiveTrans(pass2)) {
            pass2.setPipeline(cwbvhTransEntry!.pipeline!);
            pass2.setBindGroup(0,cwbvhTransG0);
            pass2.setBindGroup(1,cwbvhTransG1);
            pass2.dispatchWorkgroupsIndirect(this.tileIndirectBuffer!,16);
          }
        }
      } else {
        const partition = alphaPartitionEntry!.pipeline!;
        const partitionGroup = this.bindGroups.create(this.device, {layout:alphaPartitionEntry!.layouts![0]!,entries:[
          {binding:0,resource:{buffer:this.activeTilesBuffer!}},
          {binding:1,resource:{buffer:this.alphaChunkArgs!}},
          {binding:2,resource:{buffer:this.paramsBuffer!}}
        ]});
        pass2.setPipeline(partition); pass2.setBindGroup(0,partitionGroup);
        pass2.dispatchWorkgroups(Math.ceil(alphaChunks * 2 / 64));
        const opaqueChunks = alphaChunks;
        const run = (kind: number, maxChunks: number, p: GPUComputePipeline, g0: GPUBindGroup, g1: GPUBindGroup, resolveEntry: PipelineEntry) => {
          const resolve = resolveEntry.pipeline!;
          const resolveG0 = this.bindGroups.create(this.device, {layout:resolveEntry.layouts![0]!,entries:[
            {binding:0,resource:{buffer:this.rawVisDistBuffer!}},
            ...(kind===1?[{binding:1,resource:{buffer:this.rawTint!}}]:[]),
            ...(auditActive?[{binding:2,resource:{buffer:this.traceAuditBuffer!}}]:[])
          ]});
          const resolveG1 = this.bindGroups.create(this.device, {layout:resolveEntry.layouts![1]!,entries:[
            {binding:0,resource:{buffer:batch.requests}},
            {binding:1,resource:{buffer:batch.state}},
            {binding:2,resource:{buffer:batch.args,size:16}}
          ]});
          for(let chunk=0;chunk<maxChunks;chunk++) {
            const offset=(kind*alphaChunks+chunk)*alphaStride;
            const chunkResetGate={buffer:this.alphaChunkArgs!,offset:offset+16};
            batch.reset(command,pass2,chunkResetGate);
            pass2.setPipeline(p);pass2.setBindGroup(0,g0,[offset]);pass2.setBindGroup(1,g1);
            pass2.dispatchWorkgroupsIndirect(this.alphaChunkArgs!,offset);
            if (batch.encode(command,pass2,shadowQuery!,source.coverage.materials,source.feedback,chunkResetGate,kind===0&&alphaOpaqueAnyHitFrontier)) {
              pass2.setPipeline(resolve);pass2.setBindGroup(0,resolveG0);pass2.setBindGroup(1,resolveG1);
              pass2.dispatchWorkgroupsIndirect(batch.args,0);
            }
          }
        };
        run(0,opaqueChunks,cwbvhOpaqueEntry!.pipeline!,cwbvhOpaqueG0,cwbvhOpaqueG1,alphaOpaqueResolveEntry!);
        if (cwbvhTransG0 !== null && cwbvhTransG1 !== null) {
          if (transUsesAlphaBatch) {
            run(1,alphaChunks,cwbvhTransEntry!.pipeline!,cwbvhTransG0,cwbvhTransG1,alphaTransResolveEntry!);
          } else if (!encodeAdaptiveTrans(pass2)) {
            pass2.setPipeline(cwbvhTransEntry!.pipeline!);
            pass2.setBindGroup(0,cwbvhTransG0);
            pass2.setBindGroup(1,cwbvhTransG1);
            pass2.dispatchWorkgroupsIndirect(this.tileIndirectBuffer!,16);
          }
        }
      }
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
    if (hasMovingInstances) {
      const currIdentityView =
        inputs.currentIdentityTexture !== undefined && inputs.currentIdentityTexture !== null
          ? createNativeTextureView(inputs.currentIdentityTexture)
          : this.dummyIdentityView!;
      const prevIdentityView =
        inputs.previousIdentityTexture !== undefined && inputs.previousIdentityTexture !== null
          ? createNativeTextureView(inputs.previousIdentityTexture)
          : this.dummyIdentityView!;
      temporalEntries.push(
        { binding: 11, resource: currIdentityView },
        { binding: 12, resource: prevIdentityView },
        { binding: 13, resource: { buffer: inputs.sourceInstancesBuffer ?? this.dummyInstances! } }
      );
    }
    temporalEntries.push({ binding: 14, resource: { buffer: this.tileFlagsBuffer! } });
    const temporalBg = this.bindGroups.create(this.device, {
      label: "SunShadow/temporal-g0",
      layout: temporalEntry!.layouts![0]!,
      entries: temporalEntries
    });

    const dilateBg = this.bindGroups.create(this.device, {
      label: "SunShadow/dilate-pyr0-g0",
      layout: dilateEntry!.layouts![0]!,
      entries: [
        { binding: 0, resource: { buffer: inputs.settings } },
        { binding: 1, resource: contactDepthView },
        { binding: 2, resource: { buffer: currHistoryBuf } },
        { binding: 3, resource: { buffer: this.dilatedMeta! } },
        { binding: 4, resource: { buffer: this.pyr0! } },
        { binding: 5, resource: outView },
        { binding: 6, resource: { buffer: this.activeTilesBuffer! } },
        { binding: 7, resource: { buffer: this.sigmaIndirectBuffer! } },
        ...(useTint ? [{ binding: 8, resource: { buffer: currTintBuf! } }] : []),
        { binding: 9, resource: { buffer: this.paramsBuffer! } },
        { binding: 10, resource: { buffer: this.tileFlagsBuffer! } }
      ]
    });

    const pyr1Bg = this.bindGroups.create(this.device, {
      label: "SunShadow/pyr1-g0",
      layout: pyrDownEntry!.layouts![0]!,
      entries: [
        { binding: 0, resource: { buffer: this.pyr1DimsBuffer! } },
        { binding: 1, resource: { buffer: this.pyr0! } },
        { binding: 2, resource: { buffer: this.pyr1! } }
      ]
    });

    const pyr2Bg = this.bindGroups.create(this.device, {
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
      { binding: 10, resource: outView },
      { binding: 11, resource: { buffer: this.activeTilesBuffer! } },
      { binding: 12, resource: { buffer: this.tileFlagsBuffer! } }
    ];
    const sigmaBg = this.bindGroups.create(this.device, {
      label: "SunShadow/sigma-g0",
      layout: sigmaEntry!.layouts![0]!,
      entries: sigmaEntries
    });

    const [, , p1w, p1h, p2w, p2h] = this.pyrDims;

    if (this.splitSigmaPassForTiming) {
      // Diagnostic-only split timing (default false): exposes per-dispatch GPU timestamps (occ 0..4) for R2.12 Lab.
      const pTemp = beginNativeComputePass(command, SCOPE_SUN_SHADOW_SIGMA, { label: "SunShadow/TemporalAccum" });
      pTemp.setPipeline(temporalEntry!.pipeline!);
      pTemp.setBindGroup(0, temporalBg);
      pTemp.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
      pTemp.end();

      const pDil = beginNativeComputePass(command, SCOPE_SUN_SHADOW_SIGMA, { label: "SunShadow/DilateAndPyr0" });
      pDil.setPipeline(dilateEntry!.pipeline!);
      pDil.setBindGroup(0, dilateBg);
      pDil.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
      pDil.end();

      const pPyr1 = beginNativeComputePass(command, SCOPE_SUN_SHADOW_SIGMA, { label: "SunShadow/PyrDown1" });
      pPyr1.setPipeline(pyrDownEntry!.pipeline!);
      pPyr1.setBindGroup(0, pyr1Bg);
      pPyr1.dispatchWorkgroups(Math.ceil(p1w / 8), Math.ceil(p1h / 8));
      pPyr1.end();

      const pPyr2 = beginNativeComputePass(command, SCOPE_SUN_SHADOW_SIGMA, { label: "SunShadow/PyrDown2" });
      pPyr2.setPipeline(pyrDownEntry!.pipeline!);
      pPyr2.setBindGroup(0, pyr2Bg);
      pPyr2.dispatchWorkgroups(Math.ceil(p2w / 8), Math.ceil(p2h / 8));
      pPyr2.end();

      const pSig = beginNativeComputePass(command, SCOPE_SUN_SHADOW_SIGMA, { label: "SunShadow/SigmaResolve" });
      pSig.setPipeline(sigmaEntry!.pipeline!);
      pSig.setBindGroup(0, sigmaBg);
      pSig.dispatchWorkgroupsIndirect(this.sigmaIndirectBuffer!, 0);
      pSig.end();
    } else {
      const pass3 = beginNativeComputePass(command, SCOPE_SUN_SHADOW_SIGMA, {
        label: "SunShadow/SIGMA-Pyramid"
      });
      pass3.setPipeline(temporalEntry!.pipeline!);
      pass3.setBindGroup(0, temporalBg);
      pass3.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));

      pass3.setPipeline(dilateEntry!.pipeline!);
      pass3.setBindGroup(0, dilateBg);
      pass3.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));

      if (pyrDown12Entry?.pipeline !== undefined) {
        const pyr12Bg = this.bindGroups.create(this.device, {
          label: "SunShadow/pyr12-g0",
          layout: pyrDown12Entry.layouts![0]!,
          entries: [
            { binding: 0, resource: { buffer: this.pyr1DimsBuffer! } },
            { binding: 1, resource: { buffer: this.pyr0! } },
            { binding: 2, resource: { buffer: this.pyr1! } },
            { binding: 3, resource: { buffer: this.pyr2! } },
            { binding: 4, resource: { buffer: this.activeTilesBuffer! } }
          ]
        });
        pass3.setPipeline(pyrDown12Entry.pipeline);
        pass3.setBindGroup(0, pyr12Bg);
        pass3.dispatchWorkgroups(Math.ceil(p1w / 8), Math.ceil(p1h / 8));
      } else {
        pass3.setPipeline(pyrDownEntry!.pipeline!);
        pass3.setBindGroup(0, pyr1Bg);
        pass3.dispatchWorkgroups(Math.ceil(p1w / 8), Math.ceil(p1h / 8));

        pass3.setBindGroup(0, pyr2Bg);
        pass3.dispatchWorkgroups(Math.ceil(p2w / 8), Math.ceil(p2h / 8));
      }

      pass3.setPipeline(sigmaEntry!.pipeline!);
      pass3.setBindGroup(0, sigmaBg);
      pass3.dispatchWorkgroupsIndirect(this.sigmaIndirectBuffer!, 0);
      pass3.end();
    }

    this.historyIndex = currIdx;
    this.historyValid = true;
    this.staticStableFrames = canTrackStaticHold ? Math.min(this.staticStableFrames + 1, 64) : 0;
    this.prevJitter = [currJitter[0], currJitter[1]];
    this.prevSunDir = sNorm;
    this.prevShadowOpticsEpoch = shadowQuery?.shadowOpticsEpoch ?? null;
    if (currVp != null && currVp.length >= 16) {
      if (this.prevUnjitteredVp === null) {
        this.prevUnjitteredVp = new Float32Array(16);
      }
      for (let i = 0; i < 16; i++) {
        this.prevUnjitteredVp[i] = currVp[i]!;
      }
    } else {
      this.prevUnjitteredVp = null;
    }
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.releaseResources();
    this.bindGroups.clear();
    this.classifyPipelines.clear();
    this.distanceHaloPipelines.clear();
    this.cwbvhPipelines.clear();
    this.transCoarsePipelines.clear();
    this.transRefinePipelines.clear();
    this.transResolvePipeline = null;
    this.alphaPipelines.clear();
    this.temporalPipelines.clear();
    this.dilatePyr0Pipelines.clear();
    this.sigmaPipelines.clear();
    this.pyrDownPipeline = null;
    this.pyrDown12Pipeline = null;
  }
}

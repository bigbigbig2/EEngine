/**
 * Unified Single-Pass Sun Shadow Resolve Owner (`SunShadow/CSM-PCSS-Resolve`).
 *
 * Replaces legacy 2,522-line 3-Stage CWBVH-8 + 6-pass SIGMA-Pyramid + 3-stage temporal history
 * with ONE full-resolution compute pass reading the 4-cascade stabilized CSM in the shared
 * 4096x4096 depth atlas (`UnifiedShadowSystem`) + inline 6-step screen-space contact shadow.
 * Zero persistent VRAM history, zero static-camera tile-hold cheats, instant Frame-0 convergence.
 */
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";
import type { GiBroadUncertainRiskResources } from "../gi/GiBroadUncertainRisk.js";
import {
  packSunShadowResolveParams,
  SUN_SHADOW_FLAGS,
  SUN_SHADOW_RESOLVE_PARAMS_BYTES,
  sunShadowResolveWgsl
} from "../../shaders/lighting/sun_shadow_v2.js";

const SCOPE_SUN_SHADOW_RESOLVE = 362;
const COMPUTE = 4; // GPUShaderStage.COMPUTE (Node/SSR safe)

export interface ContactShadowSettings {
  enabled: "auto" | boolean;
  surfaceThickness: number;
  bilinearThreshold: number;
  shadowContrast: number;
  ignoreEdgePixels: boolean;
  useEarlyOut: boolean;
  maxLocalLights: number;
  localMaxDistance: number;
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
  readonly sceneMinY: number;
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
  readonly sunConstantsBuffer: GPUBuffer;
  readonly shadowAtlasView: GPUTextureView;
  readonly compareSampler: GPUSampler;
  readonly contactDepthTexture: GPUTexture;
  readonly deferredRt2View: GPUTextureView | null;
  readonly outputTexture: GPUTexture;
  readonly csmActive: boolean;
  readonly sunDirectionToLight: readonly [number, number, number];
  readonly tanSunAngularRadius: number;
  readonly frameIndex: number;
  readonly contactEnabled: boolean;
  readonly contactThicknessM?: number;
  readonly transparentCasterBounds?: TransparentShadowCasterBounds | null;
  readonly shadowQuery?: GiSceneQuery | null;
  readonly broadUncertainRisk?: GiBroadUncertainRiskResources | null;
}

export class SunShadowPass {
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly handles: ResourceHandle[] = [];
  private layout0: GPUBindGroupLayout | null = null;
  private pipeline: GPUComputePipeline | null = null;
  private preparePromise: Promise<void> | null = null;
  private paramsBuffer: GPUBuffer | null = null;
  private readonly paramsData = new ArrayBuffer(SUN_SHADOW_RESOLVE_PARAMS_BYTES);
  private dummyRt2: GPUTexture | null = null;
  private dummyRt2View: GPUTextureView | null = null;
  private destroyed = false;

  // Kept as minimal read-only properties for legacy devtools probe compatibility.
  public certAuditForceTrace = false;
  public disableTileEvidence = false;
  public disableHardHistoryForAudit = false;
  public traceAuditEnabled = false;
  public tileCandidateTraversalEnabled = false;
  public leanOpaqueTraversalEnabled = false;
  public certPixelAuditEnabled = false;
  public splitSigmaPassForTiming = false;
  public dispatchLimitForTesting: number | null = null;
  public alphaBatchLanesForTesting: number | null = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get allocatedBytes(): number {
    return this.paramsBuffer !== null ? SUN_SHADOW_RESOLVE_PARAMS_BYTES : 0;
  }

  get lastUsedPrimarySmrt(): boolean {
    return false;
  }

  get lastUsedLeanOpaquePipeline(): boolean {
    return false;
  }

  get lastUsedTileCandidatePipeline(): boolean {
    return false;
  }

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
    certPixelAuditWords: number;
    alphaChunkArgs: GPUBuffer | null;
  }> {
    return {
      width: 0,
      height: 0,
      tilesX: 0,
      tilesY: 0,
      tileCount: 0,
      tileEvidenceBuffer: null,
      rawVisDistBuffer: null,
      activeTilesBuffer: null,
      tileIndirectBuffer: null,
      sigmaIndirectBuffer: null,
      tileFlagsBuffer: null,
      traceAuditBuffer: null,
      certPixelAuditWords: 0,
      alphaChunkArgs: null
    };
  }

  private ensureParamsBuffer(): GPUBuffer {
    if (this.paramsBuffer !== null) {
      return this.paramsBuffer;
    }
    const buf = this.device.createBuffer({
      label: "SunShadow/CSM-PCSS params",
      size: SUN_SHADOW_RESOLVE_PARAMS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    if (this.accounting !== undefined) {
      this.handles.push(
        this.accounting.created(
          {
            kind: "buffer",
            owner: "SunShadowPass",
            category: "resident",
            bytes: buf.size,
            label: buf.label
          },
          buf
        )
      );
    }
    this.paramsBuffer = buf;
    return buf;
  }

  private ensureDummyRt2View(): GPUTextureView {
    if (this.dummyRt2View !== null) {
      return this.dummyRt2View;
    }
    const tex = this.device.createTexture({
      label: "SunShadow/dummy rt2",
      size: [1, 1],
      format: "rg32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.dummyRt2 = tex;
    this.dummyRt2View = createNativeTextureView(tex);
    return this.dummyRt2View;
  }

  preparePipelines(
    _vsmFilter?: VsmFilterMode,
    _vsmActive?: boolean,
    priority = PipelineCompilationPriority.Normal,
    _hasTransmissive?: boolean
  ): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }
    if (this.preparePromise !== null) {
      return this.preparePromise;
    }
    this.layout0 = this.device.createBindGroupLayout({
      label: "SunShadow/CSM-PCSS/g0",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 3, visibility: COMPUTE, texture: { sampleType: "uint" } },
        { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 5, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 6, visibility: COMPUTE, sampler: { type: "comparison" } },
        {
          binding: 7,
          visibility: COMPUTE,
          storageTexture: { format: "rgba8unorm", access: "write-only" }
        }
      ]
    });
    const layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.layout0] });
    const mod = this.device.createShaderModule({
      label: "SunShadow/CSM-PCSS-Resolve",
      code: sunShadowResolveWgsl()
    });
    this.preparePromise = PipelineCompilationQueue.forDevice(this.device)
      .run(
        () =>
          this.device.createComputePipelineAsync({
            label: "SunShadow/CSM-PCSS-Resolve",
            layout,
            compute: { module: mod, entryPoint: "sun_shadow_resolve" }
          }),
        "SunShadow/CSM-PCSS-Resolve",
        priority
      )
      .then((pipeline) => {
        if (!this.destroyed) {
          this.pipeline = pipeline;
        }
      });
    return this.preparePromise;
  }

  encode(command: GPUCommandContext, inputs: SunShadowEncodeInputs): void {
    if (this.destroyed || this.pipeline === null || this.layout0 === null) {
      return;
    }
    const paramsBuf = this.ensureParamsBuffer();
    let flags = 0;
    if (inputs.csmActive) {
      flags |= SUN_SHADOW_FLAGS.csmActive;
    }
    if (inputs.contactEnabled) {
      flags |= SUN_SHADOW_FLAGS.contactActive;
    }
    if (inputs.transparentCasterBounds != null) {
      flags |= SUN_SHADOW_FLAGS.hasTransBounds;
    }

    packSunShadowResolveParams(
      {
        width: inputs.width,
        height: inputs.height,
        frameIndex: inputs.frameIndex,
        flags,
        sunDir: inputs.sunDirectionToLight,
        tanSunAngularRadius: inputs.tanSunAngularRadius,
        contactThicknessM: inputs.contactThicknessM ?? 0.035,
        contactMaxDistM: 0.28,
        transBoxMin: inputs.transparentCasterBounds?.min ?? null,
        transBoxMax: inputs.transparentCasterBounds?.max ?? null
      },
      this.paramsData
    );
    command.writeBuffer(paramsBuf, 0, this.paramsData, 0, SUN_SHADOW_RESOLVE_PARAMS_BYTES);

    const g0 = this.bindGroups.create(this.device, {
      label: "SunShadow/CSM-PCSS/g0",
      layout: this.layout0,
      entries: [
        { binding: 0, resource: { buffer: inputs.settings } },
        { binding: 1, resource: { buffer: paramsBuf } },
        {
          binding: 2,
          resource: inputs.contactDepthTexture.createView({ dimension: "2d", aspect: "depth-only" })
        },
        { binding: 3, resource: inputs.deferredRt2View ?? this.ensureDummyRt2View() },
        { binding: 4, resource: { buffer: inputs.sunConstantsBuffer } },
        { binding: 5, resource: inputs.shadowAtlasView },
        { binding: 6, resource: inputs.compareSampler },
        { binding: 7, resource: createNativeTextureView(inputs.outputTexture) }
      ]
    });

    const pass = beginNativeComputePass(command.gpu_encoder, SCOPE_SUN_SHADOW_RESOLVE, {
      label: "SunShadow/CSM-PCSS-Resolve"
    });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, g0);
    pass.dispatchWorkgroups(Math.ceil(inputs.width / 8), Math.ceil(inputs.height / 8), 1);
    pass.end();
  }

  releaseResources(): void {
    // No persistent history buffers to release.
  }

  releaseHistory(): void {
    // No persistent history buffers to release.
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    for (const h of this.handles) {
      this.accounting?.destroyed(h);
    }
    this.handles.length = 0;
    this.paramsBuffer?.destroy();
    this.paramsBuffer = null;
    this.dummyRt2?.destroy();
    this.dummyRt2 = null;
    this.dummyRt2View = null;
    this.pipeline = null;
    this.layout0 = null;
  }
}

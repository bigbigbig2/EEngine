import type { PerspectiveCamera } from "../../camera/PerspectiveCamera.js";
import { mat4Invert } from "../../core/math/Mat4.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { beginNativeComputePass, recordNativeFact } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { FroxelFogQuality, Scene } from "../../scene/Scene.js";
import {
  FOG_FLAG_CLOUDS_BSM,
  FOG_FLAG_ENABLED,
  FOG_FLAG_FROXEL_ENABLED,
  FOG_FLAG_HISTORY_VALID,
  FOG_FLAG_LOCAL_LIGHTING,
  FOG_FLAG_SHADOWS,
  FOG_FLAG_SOLAR_LIGHTING,
  FOG_FLAG_REVERT_GI_OFF,
  FOG_FLAG_REVERT_W4_CLOUD_FLOOR,
  FOG_FLAG_SPATIAL_FILTER,
  FOG_UNIFORM_BYTES,
} from "../../shaders/atmosphere/height_fog.js";
import { CLOUD_PARAMETERS_BYTES } from "../../shaders/clouds.js";
import {
  FOG_LOCAL_VOLUME_BYTES,
  VOLUMETRIC_FOG_INTEGRATE_WGSL,
  volumetricFogInjectScatterWgsl,
} from "../../shaders/atmosphere/volumetric_fog.js";
import type { LocalLightWorkFrame } from "../lighting/LocalLightWorkGenerator.js";
import type { PhysicalEnvironmentView } from "./PhysicalEnvironmentRuntime.js";

export const FROXEL_QUALITY_DIMS: Readonly<Record<FroxelFogQuality, readonly [number, number, number]>> =
  Object.freeze({
    performance: Object.freeze([128, 72, 64] as const),
    balanced: Object.freeze([160, 90, 64] as const),
    quality: Object.freeze([160, 90, 96] as const),
  });

/** Byte footprint of 3x rgba16float 3D Froxel textures (ping-pong scatter A/B + integrated). */
export function froxelVolumeSetBytes(quality: FroxelFogQuality): number {
  const [w, h, d] = FROXEL_QUALITY_DIMS[quality];
  return w * h * d * 8 * 3;
}

export interface FogVsmInputs {
  readonly constants: GPUBuffer;
  readonly descriptors: {
    readonly buffer: GPUBuffer;
    readonly offset: number;
    readonly size: number;
  };
  readonly atlas: GPUTextureView;
  readonly sampler: GPUSampler;
}

export interface FogSharedShadowVolumeInputs {
  readonly view: GPUTextureView;
  readonly params: GPUBuffer;
}

/**
 * Card I/M6 W3: Zero-extra-VRAM read-only GI + SkyCloudField SH-L2 coupling inputs for Froxel Fog.
 * Provides L1/L2 World SDF sky visibility `V_sky(x)`, read-only `SHaRC 2.0` local multi-bounce,
 * 0-frame `SkyCloudField SH-L2`, and SDF local-light occlusion.
 */
export interface FogGiCouplingInputs {
  readonly coarseTable: GPUBuffer;
  readonly coarseAtlasView: GPUTextureView;
  readonly window: GPUBuffer;
  readonly sharcKeys: GPUBuffer;
  readonly sharcLife: GPUBuffer;
  readonly sharcGeometry: GPUBuffer;
  readonly sharcMaterial: GPUBuffer;
  readonly sharcIndirect: GPUBuffer;
  readonly sharcLocal: GPUBuffer;
  readonly sharcSun: GPUBuffer;
  readonly sharcWorldUniform: GPUBuffer;
  readonly skyCloudShBuffer: GPUBuffer;
}

export interface FogFrame {
  readonly enabled: boolean;
  readonly froxelEnabled: boolean;
  readonly quality: FroxelFogQuality;
  readonly grid: readonly [number, number, number];
  readonly froxelNear: number;
  readonly froxelMaxDistance: number;
  readonly revision: number;
  readonly volumeCount: number;
  readonly localLightCount: number;
  readonly bytes: number;
  readonly snapshot: ReturnType<Scene["volumetrics"]["snapshot"]>;
  readonly parametersBuffer: GPUBuffer;
  readonly volumesBuffer: GPUBuffer;
  readonly integratedView: GPUTextureView;
  /** Current world-space `(in_scattering, extinction)` 3D Froxel volume for off-axis `R -> H` media segments. */
  readonly scatterView: GPUTextureView;
  readonly sampler: GPUSampler;
  readonly viewProjection: Float32Array;
  readonly inverseViewProjection: Float32Array;
  readonly cameraWorld: readonly [number, number, number];
  readonly lightningFlash: readonly [number, number, number];
}

interface FroxelTextureSet {
  readonly quality: FroxelFogQuality;
  readonly dims: readonly [number, number, number];
  readonly scatterA: GPUTexture;
  readonly scatterB: GPUTexture;
  readonly integrated: GPUTexture;
  readonly scatterAView: GPUTextureView;
  readonly scatterBView: GPUTextureView;
  readonly integratedView: GPUTextureView;
  readonly handles: ResourceHandle[];
  readonly bytes: number;
}

const MAX_LOCAL_VOLUMES = 256;

/**
 * View-owned W2 Three-Segment Unified Fog owner:
 * - Segment 1 (0.5-300 m): Hillaire 2015 / Wronski 2014 temporal 3D Froxel volume
 *   (ping-pong scatter A/B + integrated = 21.1 MiB at balanced 160x90x64, 13.5 MiB at performance 128x72x64).
 * - Segment 2 (>300 m, or full range when Froxel disabled): closed-form dual-layer exponential height fog.
 * - Strictly lazy allocation: 0 Froxel textures and 0 passes when fog is disabled (Anchor A5).
 */
export class FogView {
  private readonly injectPipelines = new Map<string, PreparedComputePipeline>();
  private readonly preparedInjectKeys = new Set<string>();
  private readonly pendingInjectKeys = new Set<string>();
  private readonly pendingInjectTasks = new Set<Promise<unknown>>();
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly hzbMipViews = new WeakMap<GPUTexture, Map<number, GPUTextureView>>();
  private integratePipeline: PreparedComputePipeline | null = null;
  private integratePrepared = false;

  private readonly parametersBuffer: GPUBuffer;
  private readonly volumesBuffer: GPUBuffer;
  private readonly linearSampler: GPUSampler;
  private readonly nonFilteringSampler: GPUSampler;
  private readonly dummyVolumeTex: GPUTexture;
  private readonly dummyVolumeView: GPUTextureView;
  private readonly dummyCloudParams: GPUBuffer;
  private readonly dummyCloudBsmTex: GPUTexture;
  private readonly dummyCloudBsmView: GPUTextureView;
  private readonly dummyHzbTex: GPUTexture;
  private readonly dummyHzbView: GPUTextureView;

  private volumeSet: FroxelTextureSet | null = null;
  private retiredSets: FroxelTextureSet[] = [];
  private historyIndex = 0;
  private historyValid = false;
  private frameIndex = 0;
  private prevViewProj = new Float32Array(16);
  private prevCameraWorld: [number, number, number] = [0, 0, 0];
  private prevLightningPeak = 0;
  private stagedViewProj: Float32Array | null = null;
  private stagedCameraWorld: readonly [number, number, number] | null = null;
  private stagedLightningPeak: number | null = null;
  private stagedFroxelEncoded = false;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.parametersBuffer = device.createBuffer({
      label: "FogView/parameters",
      size: FOG_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    // Pre-allocate bounded local media volume buffer (256 * 112 B = 28 KiB).
    this.volumesBuffer = device.createBuffer({
      label: "FogView/localVolumes",
      size: MAX_LOCAL_VOLUMES * FOG_LOCAL_VOLUME_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.linearSampler = device.createSampler({
      label: "FogView/3d linear clamp",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      addressModeW: "clamp-to-edge",
    });
    this.nonFilteringSampler = device.createSampler({
      label: "FogView/vsm non-filtering",
      minFilter: "nearest",
      magFilter: "nearest",
    });
    this.dummyVolumeTex = device.createTexture({
      label: "FogView/dummy 1x1x1",
      size: [1, 1, 1],
      dimension: "3d",
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    this.dummyVolumeView = this.dummyVolumeTex.createView({ dimension: "3d" });
    this.dummyCloudParams = device.createBuffer({
      label: "FogView/dummy cloud params",
      size: CLOUD_PARAMETERS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.dummyCloudBsmTex = device.createTexture({
      label: "FogView/dummy cloud BSM",
      size: [1, 1, 3],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    this.dummyCloudBsmView = this.dummyCloudBsmTex.createView({ dimension: "2d-array" });
    this.dummyHzbTex = device.createTexture({
      label: "FogView/dummy HZB",
      size: [1, 1],
      format: "rg32float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    this.dummyHzbView = this.dummyHzbTex.createView({ dimension: "2d" });
  }

  private obtainHzbView(hzb: GPUTexture | null | undefined, gx: number): GPUTextureView {
    if (!hzb || hzb.width <= 1 || hzb.height <= 1) {
      return this.dummyHzbView;
    }
    const mip = Math.min(
      Math.max(0, hzb.mipLevelCount - 1),
      Math.max(0, Math.floor(Math.log2(Math.max(1, hzb.width / gx))))
    );
    let perTex = this.hzbMipViews.get(hzb);
    if (perTex === undefined) {
      perTex = new Map();
      this.hzbMipViews.set(hzb, perTex);
    }
    let view = perTex.get(mip);
    if (view === undefined) {
      view = hzb.createView({ dimension: "2d", baseMipLevel: mip, mipLevelCount: 1 });
      perTex.set(mip, view);
    }
    return view;
  }

  get parameters(): GPUBuffer {
    return this.parametersBuffer;
  }

  get volumes(): GPUBuffer {
    return this.volumesBuffer;
  }

  get integratedView(): GPUTextureView {
    return this.volumeSet?.integratedView ?? this.dummyVolumeView;
  }

  get scatterView(): GPUTextureView {
    if (this.volumeSet === null) {
      return this.dummyVolumeView;
    }
    return this.historyIndex === 0 ? this.volumeSet.scatterBView : this.volumeSet.scatterAView;
  }

  get sampler(): GPUSampler {
    return this.linearSampler;
  }

  /** Total Froxel 3D texture bytes currently allocated (0 when fog or Froxel is disabled). */
  get allocatedFroxelBytes(): number {
    return this.volumeSet?.bytes ?? 0;
  }

  get evidence(): Readonly<{ bytes: number; roles: number; quality: FroxelFogQuality | null }> {
    return {
      bytes: this.allocatedFroxelBytes,
      roles: this.volumeSet !== null ? 3 : 0,
      quality: this.volumeSet?.quality ?? null,
    };
  }

  private getInjectPipeline(
    withShadows: boolean,
    withLocalLights: boolean,
    withSharedShadowVolume = false,
    withGiCoupling = false,
    withShadowCwbvh = false
  ): PreparedComputePipeline {
    const useVsm = withShadows && !withSharedShadowVolume;
    const maxStorage = this.device.limits?.maxStorageBuffersPerShaderStage ?? 16;
    const canGi = withGiCoupling && maxStorage >= 14;
    const shadowCwbvhStorage = 1 + (useVsm ? 1 : 0) + (withLocalLights ? 3 : 0) + 4;
    const canShadowCwbvh = !canGi && withShadowCwbvh && maxStorage >= shadowCwbvhStorage;
    const key = `${useVsm}/${withLocalLights}/${withSharedShadowVolume}/${canGi}/${canShadowCwbvh}`;
    let pipeline = this.injectPipelines.get(key);
    if (pipeline === undefined) {
      const group0Layout = this.device.createBindGroupLayout({
        label: `FogView/InjectGroup0 ${key}`,
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
          { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
          { binding: 8, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          { binding: 9, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          {
            binding: 10,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" },
          },
          { binding: 11, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
          { binding: 12, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "2d-array" } },
          { binding: 13, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
          {
            binding: 14,
            visibility: GPUShaderStage.COMPUTE,
            texture: { sampleType: "unfilterable-float", viewDimension: "2d" },
          },
        ],
      });
      const bindGroupLayouts: GPUBindGroupLayout[] = [group0Layout];
      if (useVsm || withLocalLights || withSharedShadowVolume) {
        const group1Entries: GPUBindGroupLayoutEntry[] = [];
        if (useVsm) {
          group1Entries.push(
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth", viewDimension: "2d" } },
            { binding: 3, visibility: GPUShaderStage.COMPUTE, sampler: { type: "non-filtering" } }
          );
        }
        if (withLocalLights) {
          group1Entries.push(
            { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
          );
        }
        if (withSharedShadowVolume) {
          group1Entries.push(
            { binding: 8, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
            { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } }
          );
        }
        bindGroupLayouts.push(
          this.device.createBindGroupLayout({
            label: `FogView/InjectGroup1 ${key}`,
            entries: group1Entries,
          })
        );
      }
      if (canGi) {
        bindGroupLayouts.push(
          this.device.createBindGroupLayout({
            label: `FogView/InjectGiCoupling ${key}`,
            entries: [
              { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
              { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
              { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 10, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
              { binding: 11, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
            ],
          })
        );
      } else if (canShadowCwbvh) {
        bindGroupLayouts.push(
          this.device.createBindGroupLayout({
            label: `FogView/InjectShadowCwbvh ${key}`,
            entries: [
              { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            ],
          })
        );
      }
      pipeline = new PreparedComputePipeline(this.device, {
        label: `FogView/InjectAndScatter ${key}`,
        layout: this.device.createPipelineLayout({ bindGroupLayouts }),
        compute: {
          module: this.device.createShaderModule({
            code: volumetricFogInjectScatterWgsl(
              useVsm,
              withLocalLights,
              withSharedShadowVolume,
              canGi,
              canShadowCwbvh
            ),
          }),
          entryPoint: "main",
        },
      });
      this.injectPipelines.set(key, pipeline);
    }
    return pipeline;
  }

  private getIntegratePipeline(): PreparedComputePipeline {
    if (this.integratePipeline === null) {
      this.integratePipeline = new PreparedComputePipeline(this.device, {
        label: "FogView/Integrate",
        layout: "auto",
        compute: {
          module: this.device.createShaderModule({ code: VOLUMETRIC_FOG_INTEGRATE_WGSL }),
          entryPoint: "main",
        },
      });
    }
    return this.integratePipeline;
  }

  async prepare(options?: {
    shadows?: boolean;
    localLights?: boolean;
    sharedShadowVolume?: boolean;
    giCoupling?: boolean;
    shadowCwbvh?: boolean;
  }): Promise<void> {
    if (this.destroyed) {
      return;
    }
    const maxStorage = this.device.limits?.maxStorageBuffersPerShaderStage ?? 16;
    const canGiLimit = maxStorage >= 14;
    const giOpt = Boolean(options?.giCoupling) && canGiLimit;
    const useVsmOpt = Boolean(options?.shadows) && !options?.sharedShadowVolume;
    const locOpt = Boolean(options?.localLights);
    const shvOpt = Boolean(options?.sharedShadowVolume);
    const shadowStorage = 1 + (useVsmOpt ? 1 : 0) + (locOpt ? 3 : 0) + 4;
    const scOpt = !giOpt && Boolean(options?.shadowCwbvh) && maxStorage >= shadowStorage;
    const mkKey = (s: boolean, l: boolean, sv: boolean, gi: boolean, sc: boolean): string =>
      `${s ? 1 : 0}/${l ? 1 : 0}/${sv ? 1 : 0}/${gi ? 1 : 0}/${sc ? 1 : 0}`;
    const combos: readonly (readonly [boolean, boolean, boolean, boolean, boolean, string])[] =
      options !== undefined
        ? [
            [useVsmOpt, locOpt, shvOpt, giOpt, scOpt, mkKey(useVsmOpt, locOpt, shvOpt, giOpt, scOpt)],
            ...(giOpt || scOpt
              ? [
                  [
                    useVsmOpt,
                    locOpt,
                    shvOpt,
                    false,
                    false,
                    mkKey(useVsmOpt, locOpt, shvOpt, false, false),
                  ] as const,
                ]
              : []),
          ]
        : [
            [false, false, false, false, false, "0/0/0/0/0"],
            [false, true, false, false, false, "0/1/0/0/0"],
            [true, false, false, false, false, "1/0/0/0/0"],
            [true, true, false, false, false, "1/1/0/0/0"],
            [false, false, true, false, false, "0/0/1/0/0"],
            [false, true, true, false, false, "0/1/1/0/0"],
          ];
    await Promise.all([
      ...combos.map(([s, l, sv, gi, sc]) => this.getInjectPipeline(s, l, sv, gi, sc).prepare()),
      this.getIntegratePipeline().prepare(),
    ]);
    for (const [, , , , , key] of combos) {
      this.preparedInjectKeys.add(key);
    }
    this.integratePrepared = true;
  }

  resetHistory(): void {
    this.historyValid = false;
    this.frameIndex = 0;
  }

  async waitForPendingPipelines(): Promise<void> {
    while (this.pendingInjectTasks.size > 0) {
      await Promise.all([...this.pendingInjectTasks]);
    }
  }

  private ensureVolumeSet(quality: FroxelFogQuality): FroxelTextureSet {
    if (this.volumeSet !== null && this.volumeSet.quality === quality) {
      return this.volumeSet;
    }
    if (this.volumeSet !== null) {
      this.retiredSets.push(this.volumeSet);
      this.volumeSet = null;
      this.historyValid = false;
      this.bindGroups.clear();
    }
    const dims = FROXEL_QUALITY_DIMS[quality];
    const [w, h, d] = dims;
    const oneBytes = w * h * d * 8;
    const totalBytes = oneBytes * 3;
    const usage =
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_SRC;

    const scatterA = this.device.createTexture({
      label: `FogView/scatterA (${quality})`,
      size: [w, h, d],
      dimension: "3d",
      format: "rgba16float",
      usage,
    });
    const scatterB = this.device.createTexture({
      label: `FogView/scatterB (${quality})`,
      size: [w, h, d],
      dimension: "3d",
      format: "rgba16float",
      usage,
    });
    const integrated = this.device.createTexture({
      label: `FogView/integrated (${quality})`,
      size: [w, h, d],
      dimension: "3d",
      format: "rgba16float",
      usage,
    });
    const handles: ResourceHandle[] = [];
    if (this.accounting) {
      handles.push(
        this.accounting.created(
          { kind: "texture", category: "history", owner: "FogView", bytes: oneBytes, label: scatterA.label },
          scatterA
        ),
        this.accounting.created(
          { kind: "texture", category: "history", owner: "FogView", bytes: oneBytes, label: scatterB.label },
          scatterB
        ),
        this.accounting.created(
          { kind: "texture", category: "resident", owner: "FogView", bytes: oneBytes, label: integrated.label },
          integrated
        )
      );
    }
    this.volumeSet = {
      quality,
      dims,
      scatterA,
      scatterB,
      integrated,
      scatterAView: scatterA.createView({ dimension: "3d" }),
      scatterBView: scatterB.createView({ dimension: "3d" }),
      integratedView: integrated.createView({ dimension: "3d" }),
      handles,
      bytes: totalBytes,
    };
    this.historyIndex = 0;
    this.historyValid = false;
    return this.volumeSet;
  }

  private destroySet(set: FroxelTextureSet): void {
    set.scatterA.destroy();
    set.scatterB.destroy();
    set.integrated.destroy();
    for (const handle of set.handles) {
      this.accounting?.destroyed(handle);
    }
  }

  /**
   * Stages CPU fog parameters & local volume records onto the command encoder.
   * When fog is disabled, writes a disabled 288 B uniform and allocates 0 Froxel VRAM.
   */
  stage(
    command: GPUCommandContext,
    scene: Scene,
    camera: PerspectiveCamera,
    localLightWork: LocalLightWorkFrame | null = null,
    mediaSnapshot?: ReturnType<Scene["volumetrics"]["snapshot"]>,
    options?: {
      readonly viewProjection?: ArrayLike<number>;
      readonly inverseViewProjection?: ArrayLike<number>;
      readonly frameIndex?: number;
      readonly lightningFlash?: readonly [number, number, number];
      readonly resetHistory?: boolean;
    }
  ): FogFrame {
    if (this.destroyed) {
      throw new Error("FogView is destroyed");
    }
    if (options?.resetHistory) {
      this.historyValid = false;
    }

    const snapshot = mediaSnapshot ?? scene.volumetrics.snapshot();
    const height = snapshot.height;
    const enabled = height.enabled || snapshot.volumes.length > 0;
    const froxelEnabled = enabled && height.froxelEnabled;
    const quality = height.froxelQuality;
    const grid = FROXEL_QUALITY_DIMS[quality];

    const viewProj = new Float32Array(16);
    const invViewProj = new Float32Array(16);
    if (options?.viewProjection !== undefined && options?.inverseViewProjection !== undefined) {
      viewProj.set(options.viewProjection);
      invViewProj.set(options.inverseViewProjection);
    } else {
      const vp = multiplyMat4(camera.projectionMatrix, camera.viewMatrix);
      viewProj.set(vp);
      mat4Invert(invViewProj, vp);
    }

    const cameraWorld: readonly [number, number, number] = [
      camera.position.x,
      camera.position.y,
      camera.position.z,
    ];
    const lightningFlash: readonly [number, number, number] = options?.lightningFlash ?? [0, 0, 0];
    const curLightningPeak = Math.max(lightningFlash[0], lightningFlash[1], lightningFlash[2]);
    // USGRF Pillar 1: flush Froxel temporal EMA on lightning onset/extinction so W6 flashes hit on f0 and leave 0.000 ghost on f3+.
    const lightningJump =
      Math.abs(curLightningPeak - this.prevLightningPeak) > 0.05 ||
      (curLightningPeak > 1e-4) !== (this.prevLightningPeak > 1e-4);
    const useFroxelHistory = this.historyValid && froxelEnabled && !lightningJump;

    let activeSet: FroxelTextureSet | null = null;
    if (froxelEnabled) {
      activeSet = this.ensureVolumeSet(quality);
    }

    const volumeCount = Math.min(snapshot.volumes.length, MAX_LOCAL_VOLUMES);
    if (enabled && volumeCount > 0) {
      const volData = packLocalMediaVolumes(snapshot.volumes.slice(0, volumeCount));
      command.writeBuffer(this.volumesBuffer, 0, volData, 0, volData.byteLength);
    }

    const localLightCount =
      enabled && height.localLighting && localLightWork !== null
        ? localLightWork.request.publication.ids.length
        : 0;
    const spatialFilterEnabled = height.spatialFilter && height.temporalBlend > 0.01;
    const cameraForward = deriveCameraForward(invViewProj, cameraWorld, camera.worldMatrix);

    let flags = 0;
    if (enabled) {
      flags |= FOG_FLAG_ENABLED;
    }
    if (froxelEnabled) {
      flags |= FOG_FLAG_FROXEL_ENABLED;
    }
    if (height.solarLighting) {
      flags |= FOG_FLAG_SOLAR_LIGHTING;
    }
    if (height.localLighting && localLightCount > 0) {
      flags |= FOG_FLAG_LOCAL_LIGHTING;
    }
    if (height.shadows) {
      flags |= FOG_FLAG_SHADOWS;
    }
    if (useFroxelHistory) {
      flags |= FOG_FLAG_HISTORY_VALID;
    }
    if (scene.physical_environment?.weather?.snapshot().enabled) {
      flags |= FOG_FLAG_CLOUDS_BSM;
    }
    if (spatialFilterEnabled) {
      flags |= FOG_FLAG_SPATIAL_FILTER;
    }
    if (captureAmortizationOff("revert.m5-froxel-gi-off")) {
      flags |= FOG_FLAG_REVERT_GI_OFF;
    }
    if (captureAmortizationOff("revert.m5-clouds-ibl")) {
      flags |= FOG_FLAG_REVERT_W4_CLOUD_FLOOR;
    }

    const uniformData = packFogParameters({
      invViewProj,
      prevViewProj: this.historyValid ? this.prevViewProj : viewProj,
      cameraWorld,
      prevCameraWorld: this.historyValid ? this.prevCameraWorld : cameraWorld,
      cameraForward,
      startDistance: height.startDistance,
      froxelNear: height.froxelNear,
      froxelFar: height.froxelMaxDistance,
      grid,
      primaryScattering: height.enabled ? height.scattering : [0, 0, 0],
      primaryExtinction: height.enabled ? height.extinction : [0, 0, 0],
      g: height.g,
      baseHeight: height.baseHeight,
      heightFalloff: height.heightFalloff,
      maxDistance: height.maxDistance,
      secondDensity: height.enabled ? height.secondDensity : 0,
      secondBaseHeight: height.secondBaseHeight,
      secondHeightFalloff: height.secondHeightFalloff,
      noiseStrength: height.noiseStrength,
      noiseScale: height.noiseScale,
      temporalBlend: useFroxelHistory ? height.temporalBlend : 0.0,
      flags,
      volumeCount,
      frameIndex: this.frameIndex,
      localLightCount,
      lightningFlash,
      skyContribution: height.skyContribution,
      inscatterColor: height.inscatterColor,
      maxOpacity: height.maxOpacity,
      inscatterExponent: height.inscatterExponent,
      emissiveColor: height.emissiveColor,
      spatialFilterStrength: spatialFilterEnabled ? 1.0 : 0.0,
    });
    command.writeBuffer(this.parametersBuffer, 0, uniformData, 0, uniformData.byteLength);

    this.stagedViewProj = viewProj;
    this.stagedCameraWorld = cameraWorld;
    this.stagedLightningPeak = curLightningPeak;
    this.stagedFroxelEncoded = false;

    const bytes = activeSet?.bytes ?? 0;
    recordNativeFact(command.gpu_encoder, "fog.cells", froxelEnabled ? grid[0] * grid[1] * grid[2] : 0);
    recordNativeFact(command.gpu_encoder, "fog.bytes", bytes);

    return {
      enabled,
      froxelEnabled,
      quality,
      grid,
      froxelNear: height.froxelNear,
      froxelMaxDistance: height.froxelMaxDistance,
      revision: snapshot.revision,
      volumeCount,
      localLightCount,
      bytes,
      snapshot,
      parametersBuffer: this.parametersBuffer,
      volumesBuffer: this.volumesBuffer,
      integratedView: activeSet?.integratedView ?? this.dummyVolumeView,
      scatterView:
        activeSet !== null
          ? this.historyIndex === 0
            ? activeSet.scatterBView
            : activeSet.scatterAView
          : this.dummyVolumeView,
      sampler: this.linearSampler,
      viewProjection: viewProj,
      inverseViewProjection: invViewProj,
      cameraWorld,
      lightningFlash,
    };
  }

  /**
   * Encodes Pass 1 (`FogView/InjectAndScatter`) + Pass 2 (`FogView/Integrate`) when Froxel is active.
   * No-op (0 compute passes) when fog or Froxel is disabled.
   */
  encode(
    command: GPUCommandContext,
    frame: FogFrame,
    environment: PhysicalEnvironmentView,
    localLightWork: LocalLightWorkFrame | null = null,
    vsm?: FogVsmInputs,
    hzb: GPUTexture | null = null,
    sharedShadowVolume?: FogSharedShadowVolumeInputs,
    giCoupling?: FogGiCouplingInputs,
    encodeShadowCwbvhGroup?: (layout: GPUBindGroupLayout) => GPUBindGroup | null
  ): void {
    if (this.destroyed || !frame.enabled || !frame.froxelEnabled || this.volumeSet === null) {
      return;
    }

    const withSharedShadowVolume = Boolean(frame.snapshot.height.shadows && sharedShadowVolume !== undefined);
    const withShadows = Boolean(frame.snapshot.height.shadows && !withSharedShadowVolume && vsm !== undefined);
    const withLocalLights = Boolean(
      frame.snapshot.height.localLighting &&
        frame.localLightCount > 0 &&
        localLightWork !== null
    );
    const maxStorage = this.device.limits?.maxStorageBuffersPerShaderStage ?? 16;
    const withGiCoupling = Boolean(giCoupling !== undefined && maxStorage >= 14);
    const shadowStorage = 1 + (withShadows ? 1 : 0) + (withLocalLights ? 3 : 0) + 4;
    let shadowCwbvhProbeGroup: GPUBindGroup | null = null;
    let wantShadowCwbvh = Boolean(!withGiCoupling && (withLocalLights || !withSharedShadowVolume) && encodeShadowCwbvhGroup !== undefined && maxStorage >= shadowStorage);
    if (wantShadowCwbvh) {
      const probePipe = this.getInjectPipeline(
        withShadows,
        withLocalLights,
        withSharedShadowVolume,
        false,
        true
      );
      if (probePipe.isPrepared) {
        const giGroupIdx = withShadows || withLocalLights || withSharedShadowVolume ? 2 : 1;
        shadowCwbvhProbeGroup = encodeShadowCwbvhGroup!(probePipe.requirePrepared().getBindGroupLayout(giGroupIdx));
        if (shadowCwbvhProbeGroup === null) {
          wantShadowCwbvh = false;
        }
      }
    }

    const key = `${withShadows ? 1 : 0}/${withLocalLights ? 1 : 0}/${withSharedShadowVolume ? 1 : 0}/${withGiCoupling ? 1 : 0}/${wantShadowCwbvh ? 1 : 0}`;
    if (!this.preparedInjectKeys.has(key) || !this.integratePrepared) {
      if (!this.pendingInjectKeys.has(key)) {
        this.pendingInjectKeys.add(key);
        const task = this.prepare({
          shadows: withShadows,
          localLights: withLocalLights,
          sharedShadowVolume: withSharedShadowVolume,
          giCoupling: withGiCoupling,
          shadowCwbvh: wantShadowCwbvh,
        })
          .catch(() => undefined)
          .finally(() => {
            this.pendingInjectKeys.delete(key);
            this.pendingInjectTasks.delete(task);
          });
        this.pendingInjectTasks.add(task);
      }
      return;
    }
    const injectPipe = this.getInjectPipeline(
      withShadows,
      withLocalLights,
      withSharedShadowVolume,
      withGiCoupling,
      wantShadowCwbvh
    ).requirePrepared();
    const integratePipe = this.getIntegratePipeline().requirePrepared();

    const set = this.volumeSet;
    const readHistoryView = this.historyIndex === 0 ? set.scatterAView : set.scatterBView;
    const writeCurrentView = this.historyIndex === 0 ? set.scatterBView : set.scatterAView;
    const [gx, gy, gz] = set.dims;
    const hzbView = this.obtainHzbView(hzb, gx);

    const group0 = this.bindGroups.create(this.device, {
      layout: injectPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.parametersBuffer } },
        { binding: 1, resource: { buffer: environment.parameters } },
        { binding: 2, resource: { buffer: environment.wind.uniform } },
        { binding: 3, resource: { buffer: this.volumesBuffer } },
        { binding: 4, resource: environment.luts.views.transmittance },
        { binding: 5, resource: environment.luts.views.irradiance },
        { binding: 6, resource: environment.wind.gustView },
        { binding: 7, resource: readHistoryView },
        { binding: 8, resource: environment.luts.sampler },
        { binding: 9, resource: environment.wind.sampler },
        { binding: 10, resource: writeCurrentView },
        { binding: 11, resource: { buffer: environment.clouds?.parameters ?? this.dummyCloudParams } },
        { binding: 12, resource: environment.clouds?.bsm ?? this.dummyCloudBsmView },
        {
          binding: 13,
          resource: environment.atmosphereView?.skyView ?? environment.luts.views.worldSkyView,
        },
        { binding: 14, resource: hzbView },
      ],
    });

    const injectPass = beginNativeComputePass(command.gpu_encoder, 346, {
      label: "FogView/InjectAndScatter",
    });
    injectPass.setPipeline(injectPipe);
    injectPass.setBindGroup(0, group0);

    if (withShadows || withLocalLights || withSharedShadowVolume) {
      const group1Entries: GPUBindGroupEntry[] = [];
      if (withShadows && vsm !== undefined) {
        group1Entries.push(
          { binding: 0, resource: { buffer: vsm.constants } },
          {
            binding: 1,
            resource: {
              buffer: vsm.descriptors.buffer,
              offset: vsm.descriptors.offset,
              size: vsm.descriptors.size,
            },
          },
          { binding: 2, resource: vsm.atlas },
          { binding: 3, resource: this.nonFilteringSampler }
        );
      }
      if (withLocalLights && localLightWork !== null) {
        group1Entries.push(
          { binding: 4, resource: { buffer: localLightWork.request.publication.buffer } },
          { binding: 5, resource: { buffer: localLightWork.data } },
          { binding: 6, resource: { buffer: localLightWork.parameters } },
          { binding: 7, resource: localLightWork.lookupBinding }
        );
      }
      if (withSharedShadowVolume && sharedShadowVolume !== undefined) {
        group1Entries.push(
          { binding: 8, resource: sharedShadowVolume.view },
          { binding: 9, resource: { buffer: sharedShadowVolume.params } }
        );
      }
      const group1 = this.bindGroups.create(this.device, {
        layout: injectPipe.getBindGroupLayout(1),
        entries: group1Entries,
      });
      injectPass.setBindGroup(1, group1);
    }

    if (withGiCoupling && giCoupling !== undefined) {
      const giGroupIdx = withShadows || withLocalLights || withSharedShadowVolume ? 2 : 1;
      const giGroup = this.bindGroups.create(this.device, {
        layout: injectPipe.getBindGroupLayout(giGroupIdx),
        entries: [
          { binding: 0, resource: { buffer: giCoupling.coarseTable } },
          { binding: 1, resource: giCoupling.coarseAtlasView },
          { binding: 2, resource: { buffer: giCoupling.window } },
          { binding: 3, resource: { buffer: giCoupling.sharcKeys } },
          { binding: 4, resource: { buffer: giCoupling.sharcLife } },
          { binding: 5, resource: { buffer: giCoupling.sharcGeometry } },
          { binding: 6, resource: { buffer: giCoupling.sharcMaterial } },
          { binding: 7, resource: { buffer: giCoupling.sharcIndirect } },
          { binding: 8, resource: { buffer: giCoupling.sharcLocal } },
          { binding: 9, resource: { buffer: giCoupling.sharcSun } },
          { binding: 10, resource: { buffer: giCoupling.sharcWorldUniform } },
          { binding: 11, resource: { buffer: giCoupling.skyCloudShBuffer } },
        ],
      });
      injectPass.setBindGroup(giGroupIdx, giGroup);
    } else if (wantShadowCwbvh && shadowCwbvhProbeGroup !== null) {
      const giGroupIdx = withShadows || withLocalLights || withSharedShadowVolume ? 2 : 1;
      injectPass.setBindGroup(giGroupIdx, shadowCwbvhProbeGroup);
    }

    injectPass.dispatchWorkgroups(Math.ceil(gx / 4), Math.ceil(gy / 4), Math.ceil(gz / 4));
    injectPass.end();

    const integrateGroup = this.bindGroups.create(this.device, {
      layout: integratePipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.parametersBuffer } },
        { binding: 1, resource: writeCurrentView },
        { binding: 2, resource: set.integratedView },
      ],
    });
    const integratePass = beginNativeComputePass(command.gpu_encoder, 347, {
      label: "FogView/Integrate",
    });
    integratePass.setPipeline(integratePipe);
    integratePass.setBindGroup(0, integrateGroup);
    integratePass.dispatchWorkgroups(Math.ceil(gx / 8), Math.ceil(gy / 8), 1);
    integratePass.end();

    this.stagedFroxelEncoded = true;
  }

  /** Commits temporal ping-pong flip & previous view-projection after frame submission. */
  commit(gpuDone?: Promise<unknown>): void {
    if (this.stagedFroxelEncoded) {
      this.historyIndex = 1 - this.historyIndex;
      this.historyValid = true;
      this.frameIndex = (this.frameIndex + 1) & 0x7fffffff;
    }
    if (this.stagedViewProj !== null) {
      this.prevViewProj.set(this.stagedViewProj);
      this.stagedViewProj = null;
    }
    if (this.stagedCameraWorld !== null) {
      this.prevCameraWorld[0] = this.stagedCameraWorld[0];
      this.prevCameraWorld[1] = this.stagedCameraWorld[1];
      this.prevCameraWorld[2] = this.stagedCameraWorld[2];
      this.stagedCameraWorld = null;
    }
    if (this.stagedLightningPeak !== null) {
      this.prevLightningPeak = this.stagedLightningPeak;
      this.stagedLightningPeak = null;
    }
    this.stagedFroxelEncoded = false;

    if (this.retiredSets.length > 0) {
      const retired = this.retiredSets.splice(0);
      const releaseAll = () => {
        for (const set of retired) {
          this.destroySet(set);
        }
      };
      if (gpuDone !== undefined) {
        void gpuDone.then(releaseAll).catch(releaseAll);
      } else {
        releaseAll();
      }
    }
  }

  /** Aborts staged frame without flipping temporal ping-pong or polluting prior view-projection. */
  abort(): void {
    this.stagedViewProj = null;
    this.stagedCameraWorld = null;
    this.stagedLightningPeak = null;
    this.stagedFroxelEncoded = false;
  }

  /** Releases Froxel 3D textures after GPU fence completes when fog is turned off (0 VRAM idle guarantee). */
  release(gpuDone: Promise<unknown>): void {
    if (this.volumeSet !== null) {
      this.retiredSets.push(this.volumeSet);
      this.volumeSet = null;
      this.historyValid = false;
      this.bindGroups.clear();
    }
    const retired = this.retiredSets.splice(0);
    if (retired.length > 0) {
      void gpuDone
        .then(() => {
          for (const set of retired) {
            this.destroySet(set);
          }
        })
        .catch(() => {
          for (const set of retired) {
            this.destroySet(set);
          }
        });
    }
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    if (this.volumeSet !== null) {
      this.destroySet(this.volumeSet);
      this.volumeSet = null;
    }
    for (const set of this.retiredSets) {
      this.destroySet(set);
    }
    this.retiredSets = [];
    this.bindGroups.clear();
    this.parametersBuffer.destroy();
    this.volumesBuffer.destroy();
    this.dummyVolumeTex.destroy();
    this.dummyCloudParams.destroy();
    this.dummyCloudBsmTex.destroy();
    this.dummyHzbTex.destroy();
  }
}

interface PackFogUniformInput {
  readonly invViewProj: Float32Array;
  readonly prevViewProj: Float32Array;
  readonly cameraWorld: readonly [number, number, number];
  readonly prevCameraWorld?: readonly [number, number, number];
  readonly cameraForward?: readonly [number, number, number];
  readonly startDistance?: number;
  readonly froxelNear: number;
  readonly froxelFar: number;
  readonly grid: readonly [number, number, number];
  readonly primaryScattering: readonly [number, number, number];
  readonly primaryExtinction: readonly [number, number, number];
  readonly g: number;
  readonly baseHeight: number;
  readonly heightFalloff: number;
  readonly maxDistance: number;
  readonly secondDensity: number;
  readonly secondBaseHeight: number;
  readonly secondHeightFalloff: number;
  readonly noiseStrength: number;
  readonly noiseScale: number;
  readonly temporalBlend: number;
  readonly flags: number;
  readonly volumeCount: number;
  readonly frameIndex: number;
  readonly localLightCount: number;
  readonly lightningFlash: readonly [number, number, number];
  readonly skyContribution: number;
  readonly inscatterColor?: readonly [number, number, number];
  readonly maxOpacity?: number;
  readonly inscatterExponent?: number;
  readonly emissiveColor?: readonly [number, number, number];
  readonly spatialFilterStrength?: number;
}

export function packFogParameters(input: PackFogUniformInput): ArrayBuffer {
  const buffer = new ArrayBuffer(FOG_UNIFORM_BYTES);
  const f32 = new Float32Array(buffer);
  const u32 = new Uint32Array(buffer);

  // 0..63: inv_view_proj
  f32.set(input.invViewProj, 0);
  // 64..127: prev_view_proj
  f32.set(input.prevViewProj, 16);

  // 128..143: camera_world_and_near
  f32[32] = input.cameraWorld[0];
  f32[33] = input.cameraWorld[1];
  f32[34] = input.cameraWorld[2];
  f32[35] = input.froxelNear;

  // 144..159: grid_dims_and_far
  f32[36] = input.grid[0];
  f32[37] = input.grid[1];
  f32[38] = input.grid[2];
  f32[39] = input.froxelFar;

  // 160..175: primary_scattering_g
  f32[40] = input.primaryScattering[0];
  f32[41] = input.primaryScattering[1];
  f32[42] = input.primaryScattering[2];
  f32[43] = input.g;

  // 176..191: primary_extinction_falloff
  f32[44] = input.primaryExtinction[0];
  f32[45] = input.primaryExtinction[1];
  f32[46] = input.primaryExtinction[2];
  f32[47] = input.heightFalloff;

  // 192..207: height_range_and_flags
  f32[48] = input.baseHeight;
  f32[49] = input.maxDistance;
  f32[50] = input.secondBaseHeight;
  f32[51] = input.secondHeightFalloff;

  // 208..223: second_layer_and_noise
  f32[52] = input.secondDensity;
  f32[53] = input.noiseStrength;
  f32[54] = input.noiseScale;
  f32[55] = input.temporalBlend;

  // 224..239: control_and_counts (vec4u)
  u32[56] = input.flags >>> 0;
  u32[57] = input.volumeCount >>> 0;
  u32[58] = input.frameIndex >>> 0;
  u32[59] = input.localLightCount >>> 0;

  // 240..255: lightning_flash_and_sky
  f32[60] = input.lightningFlash[0];
  f32[61] = input.lightningFlash[1];
  f32[62] = input.lightningFlash[2];
  f32[63] = input.skyContribution;

  // 256..271: camera_forward_and_start
  const fwd = input.cameraForward ?? [0, 0, -1];
  f32[64] = fwd[0];
  f32[65] = fwd[1];
  f32[66] = fwd[2];
  f32[67] = input.startDistance ?? 0;

  // 272..287: inscatter_color_and_max_opacity
  const tint = input.inscatterColor ?? [1, 1, 1];
  f32[68] = tint[0];
  f32[69] = tint[1];
  f32[70] = tint[2];
  f32[71] = input.maxOpacity ?? 1.0;

  // 288..303: inscatter_exp_and_filter (z, w = emissive.r, g)
  const emissive = input.emissiveColor ?? [0, 0, 0];
  f32[72] = input.inscatterExponent ?? 0;
  f32[73] = input.spatialFilterStrength ?? 0;
  f32[74] = Math.max(0, emissive[0]);
  f32[75] = Math.max(0, emissive[1]);

  // 304..319: prev_camera_world_and_pad (w = emissive.b)
  const prevCam = input.prevCameraWorld ?? input.cameraWorld;
  f32[76] = prevCam[0];
  f32[77] = prevCam[1];
  f32[78] = prevCam[2];
  f32[79] = Math.max(0, emissive[2]);
  return buffer;
}

function deriveCameraForward(
  invViewProj: Float32Array,
  cameraWorld: readonly [number, number, number],
  worldMatrix: ArrayLike<number>
): readonly [number, number, number] {
  // Derive unit forward direction directly from Reverse-Z NDC (0, 0, 1, 1) so custom
  // viewProjection overrides always match Froxel/AerialPerspective cos_view exactly.
  const nw = invViewProj[11]! + invViewProj[15]!;
  if (Math.abs(nw) > 1e-6) {
    const dx = (invViewProj[8]! + invViewProj[12]!) / nw - cameraWorld[0];
    const dy = (invViewProj[9]! + invViewProj[13]!) / nw - cameraWorld[1];
    const dz = (invViewProj[10]! + invViewProj[14]!) / nw - cameraWorld[2];
    const len = Math.hypot(dx, dy, dz);
    if (len > 1e-6) {
      return [dx / len, dy / len, dz / len];
    }
  }
  const fx = -(worldMatrix[8] ?? 0);
  const fy = -(worldMatrix[9] ?? 0);
  const fz = -(worldMatrix[10] ?? 1);
  const flen = Math.hypot(fx, fy, fz);
  return flen > 1e-6 ? [fx / flen, fy / flen, fz / flen] : [0, 0, -1];
}

function packLocalMediaVolumes(
  volumes: ReturnType<Scene["volumetrics"]["snapshot"]>["volumes"]
): ArrayBuffer {
  const buffer = new ArrayBuffer(volumes.length * FOG_LOCAL_VOLUME_BYTES);
  const f32 = new Float32Array(buffer);
  const inv = new Float32Array(16);
  for (let i = 0; i < volumes.length; i++) {
    const v = volumes[i]!;
    const ok = mat4Invert(inv, v.transform.matrix);
    const base = i * (FOG_LOCAL_VOLUME_BYTES / 4);
    if (ok) {
      // Column-major 4x4 -> row-major 3x4 affine rows for dot(row.xyz, pos) + row.w.
      f32[base + 0] = inv[0]!;
      f32[base + 1] = inv[4]!;
      f32[base + 2] = inv[8]!;
      f32[base + 3] = inv[12]!;

      f32[base + 4] = inv[1]!;
      f32[base + 5] = inv[5]!;
      f32[base + 6] = inv[9]!;
      f32[base + 7] = inv[13]!;

      f32[base + 8] = inv[2]!;
      f32[base + 9] = inv[6]!;
      f32[base + 10] = inv[10]!;
      f32[base + 11] = inv[14]!;
    }
    f32[base + 12] = Number(v.particle_spec.scattering[0] ?? 0);
    f32[base + 13] = Number(v.particle_spec.scattering[1] ?? 0);
    f32[base + 14] = Number(v.particle_spec.scattering[2] ?? 0);
    f32[base + 15] = v.particle_spec.g;

    f32[base + 16] = Number(v.particle_spec.extinction[0] ?? 0);
    f32[base + 17] = Number(v.particle_spec.extinction[1] ?? 0);
    f32[base + 18] = Number(v.particle_spec.extinction[2] ?? 0);
    f32[base + 19] = v.density;

    f32[base + 20] = v.fade_distance;
    f32[base + 21] = v.particle_spec.radius;
    f32[base + 22] = 0;
    f32[base + 23] = 0;
  }
  return buffer;
}

function multiplyMat4(a: ArrayLike<number>, b: ArrayLike<number>): Float32Array {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4 + 0]!;
    const b1 = b[col * 4 + 1]!;
    const b2 = b[col * 4 + 2]!;
    const b3 = b[col * 4 + 3]!;
    out[col * 4 + 0] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
  return out;
}

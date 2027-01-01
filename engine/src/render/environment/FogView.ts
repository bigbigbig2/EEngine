import {fogIncidentLayout} from "../../shaders/atmosphere/fog_incident.js";
import { core8WindLayout } from "../lighting/Core8GeometryProfile.js";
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
  FOG_FLAG_OFFAXIS_ISOTROPIC,
  FOG_UNIFORM_BYTES,
} from "../../shaders/atmosphere/height_fog.js";
import { CLOUD_PARAMETERS_BYTES } from "../../shaders/clouds.js";
import {
  FOG_ALPHA_ARGS_BYTES,
  FOG_ALPHA_ARGS_RESET,
  FOG_ALPHA_FROXEL_ARGS_OFFSET,
  FOG_ALPHA_FROXEL_RECORD_VEC4S,
  FOG_ALPHA_RAY_PAYLOAD_VEC4S,
  FOG_LOCAL_VOLUME_BYTES,
  volumetricFogIntegrateWgsl,
  VOLUMETRIC_FOG_RESET_ALPHA_STEP_WGSL,
  VOLUMETRIC_FOG_RESOLVE_ALPHA_WGSL,volumetricFogResolveAlphaWgsl,
  volumetricFogInjectScatterWgsl,
} from "../../shaders/atmosphere/volumetric_fog.js";
import { GI_CORE8_ALPHA_STATE_BYTES } from "../../shaders/gi/gi_core8_alpha.js";
import { GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GiCore8AlphaTrace } from "../gi/GiCore8AlphaTrace.js";
import type { ActiveCoverageMaterials } from "../WorldSceneQuery.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";
import type { LocalLightWorkFrame } from "../lighting/LocalLightWorkGenerator.js";
import type { PhysicalEnvironmentView } from "./PhysicalEnvironmentRuntime.js";

export const FROXEL_QUALITY_DIMS: Readonly<Record<FroxelFogQuality, readonly [number, number, number]>> =
  Object.freeze({
    performance: Object.freeze([128, 72, 64] as const),
    balanced: Object.freeze([160, 90, 64] as const),
    quality: Object.freeze([160, 90, 96] as const),
  });

/** Byte footprint of 3x rgba16float 3D Froxel textures (ping-pong scatter A/B + integrated). */
export function froxelVolumeSetBytes(quality: FroxelFogQuality,rgbExtinction=false): number {
  const [w, h, d] = FROXEL_QUALITY_DIMS[quality];
  return w * h * d * 8 * (rgbExtinction?5:3);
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

export interface FogAlphaResolveInputs {
  readonly shadowQuery: GiSceneQuery;
  readonly coverageMaterials: ActiveCoverageMaterials | null;
  readonly hasMaskedMaterials: boolean;
  readonly shadowOptics?: GPUBuffer;
}

export interface FogAlphaResolveTelemetry {
  readonly active: boolean;
  readonly maxRays: number;
  readonly maxFroxels: number;
  readonly scratchBytes: number;
  readonly encodedOverflowPasses: number;
  readonly lastPendingRays: number;
  readonly lastOverflowBricks: number;
  readonly lastRemainingOverflowBricks: number;
  readonly encodedComputePasses: number;
}

const FOG_ALPHA_MAX_OVERFLOW_BRICKS = 24576;
const FOG_ALPHA_MAX_OVERFLOW_PASSES = 32;

interface FogAlphaReadbackSlot {
  readonly buffer: GPUBuffer;
  inFlight: boolean;
  pending: Promise<void>;
}

interface FogAlphaQueueState {
  readonly alphaTrace: GiCore8AlphaTrace;
  readonly rays: GPUBuffer;
  readonly entries: GPUBuffer;
  readonly state: GPUBuffer;
  readonly args: GPUBuffer;
  readonly argsReset: GPUBuffer;
  readonly ovDispatchArgs: GPUBuffer;
  readonly cfgFull: GPUBuffer;
  readonly cfgOvAtoB: GPUBuffer;
  readonly cfgOvBtoA: GPUBuffer;
  readonly resetPass0ToA: GPUBuffer;
  readonly resetOvAtoB: GPUBuffer;
  readonly resetOvBtoA: GPUBuffer;
  readonly readbackSlots: readonly FogAlphaReadbackSlot[];
  readonly maxRays: number;
  readonly maxFroxels: number;
  readonly directionalIncident:boolean;
  readonly maxBricks: number;
  readonly froxelVec4Base: number;
  readonly bytes: number;
  readonly handles: ResourceHandle[];
  retired: boolean;
}

export interface FogFrame {
  readonly enabled: boolean;
  readonly froxelEnabled: boolean;
  readonly pureAnalyticHeight: boolean;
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
  readonly rgbExtinction:boolean;
  readonly directionalIncident:boolean;
  readonly incidentBuffer:GPUBuffer|null;
  readonly scatterExtinctionView:GPUTextureView|null;
  readonly integratedTransmittanceView:GPUTextureView|null;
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
  readonly rgbExtinction:boolean;
  readonly directionalIncident:boolean;
  readonly incidentBuffer:GPUBuffer|null;
  readonly incidentLayout:ReturnType<typeof fogIncidentLayout>|null;
  readonly extinction:GPUTexture|null;
  readonly transmittance:GPUTexture|null;
  readonly extinctionView:GPUTextureView|null;
  readonly transmittanceView:GPUTextureView|null;
  readonly scatterAView: GPUTextureView;
  readonly scatterBView: GPUTextureView;
  readonly integratedView: GPUTextureView;
  readonly handles: ResourceHandle[];
  readonly bytes: number;
}

const MAX_LOCAL_VOLUMES = 256;

/** Exact phase independence across every admitted scattering component.
 * This profile avoids any incident arena for a truly isotropic current source. */
export function fogUsesDirectionalIncident(snapshot:ReturnType<Scene["volumetrics"]["snapshot"]>):boolean {
  const h=snapshot.height;
  const local=snapshot.volumes.slice(0,MAX_LOCAL_VOLUMES);
  if(!h.froxelEnabled||(!h.enabled&&local.length===0))return false;
  const noScattering=(!h.enabled||h.scattering.every(v=>Math.fround(v)===0))&&local.every(v=>Array.from(v.particle_spec.scattering).every(c=>Math.fround(c)===0));
  if(noScattering)return false;
  return !((!h.enabled||Math.fround(h.g)===0)&&(!h.solarLighting||Math.fround(h.inscatterExponent)<=0)&&h.skyContribution<=0.05&&local.every(v=>Math.fround(v.particle_spec.g)===0));
}
/** Exact profile selector from actual published f32 medium coefficients. */
export function fogUsesRgbExtinction(snapshot:ReturnType<Scene["volumetrics"]["snapshot"]>):boolean {
  const height=snapshot.height;
  const chromatic=(v:ArrayLike<number>)=>Math.fround(v[0]??0)!==Math.fround(v[1]??0)||Math.fround(v[0]??0)!==Math.fround(v[2]??0);
  return height.froxelEnabled&&(height.enabled||snapshot.volumes.length>0)&&
    ((height.enabled&&chromatic(height.extinction))||snapshot.volumes.slice(0,MAX_LOCAL_VOLUMES).some(v=>chromatic(v.particle_spec.extinction)));
}

/**
 * True when active fog is pure unshadowed dual-layer analytic height fog within local range
 * (`0 < maxDistance <= 500 m`, Froxel off, no local volumes/noise/shadows/localLights/cloudsBsm).
 */
export function fogUsesPureAnalyticHeight(
  snapshot: ReturnType<Scene["volumetrics"]["snapshot"]>,
  cloudsBsmEnabled = false
): boolean {
  const height = snapshot.height;
  return (
    height.enabled &&
    !height.froxelEnabled &&
    snapshot.volumes.length === 0 &&
    height.maxDistance > 0 &&
    height.maxDistance <= 500 &&
    height.noiseStrength <= 1e-4 &&
    !height.shadows &&
    !height.localLighting &&
    !cloudsBsmEnabled
  );
}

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
  private integrateRgbPipeline:PreparedComputePipeline|null=null;
  private integrateRgbPrepared=false;
  private integratePrepared = false;
  private resolveAlphaPipeline: PreparedComputePipeline | null = null;
  private resolveAlphaIncidentPipeline:PreparedComputePipeline|null=null;
  private resetAlphaStepPipeline: PreparedComputePipeline | null = null;
  private resolveAlphaPrepared = false;
  private resolveAlphaIncidentPrepared=false;
  private alphaQueue: FogAlphaQueueState | null = null;
  private alphaQueuePending: Promise<void> | null = null;
  private alphaQueueKey = "";
  private alphaOverflowPasses = 0;
  private alphaZeroOverflowStreak = 0;
  private alphaLastPendingRays = 0;
  private alphaLastOverflowBricks = 0;
  private alphaLastRemainingOverflowBricks = 0;
  private alphaTelemetry: FogAlphaResolveTelemetry = {
    active: false,
    maxRays: 0,
    maxFroxels: 0,
    scratchBytes: 0,
    encodedOverflowPasses: 0,
    lastPendingRays: 0,
    lastOverflowBricks: 0,
    lastRemainingOverflowBricks: 0,
    encodedComputePasses: 0,
  };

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

  /** Total bytes allocated for explicit Fog alpha occlusion resolution (0 when inactive/closed). */
  get allocatedAlphaBytes(): number {
    return this.alphaQueue?.bytes ?? 0;
  }

  get lastAlphaResolveTelemetry(): FogAlphaResolveTelemetry {
    return this.alphaTelemetry;
  }

  private destroyAlphaQueue(queue: FogAlphaQueueState, fence?: Promise<unknown>): void {
    queue.retired = true;
    const releaseBuffers = (): void => {
      queue.rays.destroy();
      queue.entries.destroy();
      queue.state.destroy();
      queue.args.destroy();
      queue.argsReset.destroy();
      queue.ovDispatchArgs.destroy();
      queue.cfgFull.destroy();
      queue.cfgOvAtoB.destroy();
      queue.cfgOvBtoA.destroy();
      queue.resetPass0ToA.destroy();
      queue.resetOvAtoB.destroy();
      queue.resetOvBtoA.destroy();
      for (const slot of queue.readbackSlots) {
        try {
          slot.buffer.unmap();
        } catch {
          // Ignore already unmapped staging buffers.
        }
        slot.buffer.destroy();
      }
      for (const h of queue.handles) {
        this.accounting?.destroyed(h);
      }
    };
    const retireTrace = queue.alphaTrace.retire().catch(() => undefined);
    const waiters: Promise<unknown>[] = [retireTrace, ...queue.readbackSlots.map((s) => s.pending)];
    if (fence !== undefined) {
      waiters.push(fence);
    }
    void Promise.allSettled(waiters).then(releaseBuffers, releaseBuffers);
  }

  private retireAlphaQueue(fence?: Promise<unknown>): void {
    this.alphaQueueKey = "";
    this.alphaQueuePending = null;
    this.alphaOverflowPasses = 0;
    this.alphaZeroOverflowStreak = 0;
    this.alphaLastPendingRays = 0;
    this.alphaLastOverflowBricks = 0;
    this.alphaLastRemainingOverflowBricks = 0;
    if (this.alphaQueue !== null) {
      const stale = this.alphaQueue;
      this.alphaQueue = null;
      this.destroyAlphaQueue(stale, fence);
      this.bindGroups.clear();
    }
    this.alphaTelemetry = {
      active: false,
      maxRays: 0,
      maxFroxels: 0,
      scratchBytes: 0,
      encodedOverflowPasses: 0,
      lastPendingRays: 0,
      lastOverflowBricks: 0,
      lastRemainingOverflowBricks: 0,
      encodedComputePasses: 0,
    };
  }

  private ensureAlphaQueue(materialsCapacity: number,withWpo=false,partial=false,directionalIncident=false): FogAlphaQueueState | null {
    if (this.destroyed || materialsCapacity < 64) {
      return null;
    }
    const maxBinding = Math.min(
      this.device.limits?.maxBufferSize ?? 256 * 1024 * 1024,
      this.device.limits?.maxStorageBufferBindingSize ?? 128 * 1024 * 1024
    );
    // Size from device limits & resident coverage capacity (never device name): up to 98,304 rays / froxels
    // per pass; single full-grid Pass 0 handles sparse frames in 1 compute pass, while on-demand overflow
    // brick re-entry drains 100% alpha canopy frames without static 64-slabbing or silent drops.
    const maxRaysByBuf = Math.floor(maxBinding / Math.max(GI_SCENE_RAY_BYTES,directionalIncident?112:96));
    const maxRays = Math.max(64, Math.min(98304, materialsCapacity, maxRaysByBuf));
    const maxFroxels = maxRays;
    const maxBricks = FOG_ALPHA_MAX_OVERFLOW_BRICKS;
    if (
      this.alphaQueue !== null &&
      this.alphaQueue.maxRays <= materialsCapacity &&
      this.alphaQueue.maxRays >= Math.min(maxRays, 32768) &&
      this.alphaQueue.alphaTrace.withWpo===withWpo && this.alphaQueue.alphaTrace.partial===partial&&this.alphaQueue.directionalIncident===directionalIncident
    ) {
      return this.alphaQueue;
    }
    const key = `${maxRays}/${maxFroxels}/${maxBricks}/${withWpo}/${partial}/${directionalIncident}`;
    if (this.alphaQueuePending !== null && this.alphaQueueKey === key) {
      return null;
    }
    this.alphaQueueKey = key;
    const pending = GiCore8AlphaTrace.create(this.device, maxRays, this.accounting,withWpo,partial)
      .then((alphaTrace) => {
        if (this.destroyed || this.alphaQueueKey !== key) {
          void alphaTrace.retire().catch(() => undefined);
          return;
        }
        const handles: ResourceHandle[] = [];
        const track = (buf: GPUBuffer, label: string, bytes: number): GPUBuffer => {
          if (this.accounting !== undefined) {
            handles.push(
              this.accounting.created({
                kind: "buffer",
                owner: "FogView/AlphaResolve",
                category: "transient",
                bytes,
                label,
              }, buf)
            );
          }
          return buf;
        };
        const raysBytes = maxRays * GI_SCENE_RAY_BYTES;
        const froxelVec4Base = maxRays*(directionalIncident?2:FOG_ALPHA_RAY_PAYLOAD_VEC4S);
        const overflowABase = froxelVec4Base + maxFroxels * FOG_ALPHA_FROXEL_RECORD_VEC4S;
        const overflowBBase = overflowABase + maxBricks;
        const entriesBytes = (overflowBBase + maxBricks) * 16;
        const stateBytes = maxRays * GI_CORE8_ALPHA_STATE_BYTES;
        const rays = track(
          this.device.createBuffer({
            label: "FogView/alpha rays",
            size: raysBytes,
            usage: GPUBufferUsage.STORAGE,
          }),
          "FogView/alpha rays",
          raysBytes
        );
        const entries = track(
          this.device.createBuffer({
            label: "FogView/alpha entries",
            size: entriesBytes,
            usage: GPUBufferUsage.STORAGE,
          }),
          "FogView/alpha entries",
          entriesBytes
        );
        const state = track(
          this.device.createBuffer({
            label: "FogView/alpha state",
            size: stateBytes,
            usage: GPUBufferUsage.STORAGE,
          }),
          "FogView/alpha state",
          stateBytes
        );
        const args = track(
          this.device.createBuffer({
            label: "FogView/alpha args",
            size: FOG_ALPHA_ARGS_BYTES,
            usage:
              GPUBufferUsage.STORAGE |
              GPUBufferUsage.INDIRECT |
              GPUBufferUsage.UNIFORM |
              GPUBufferUsage.COPY_DST |
              GPUBufferUsage.COPY_SRC,
          }),
          "FogView/alpha args",
          FOG_ALPHA_ARGS_BYTES
        );
        const argsReset = track(
          this.device.createBuffer({
            label: "FogView/alpha args reset",
            size: FOG_ALPHA_ARGS_BYTES,
            usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
          }),
          "FogView/alpha args reset",
          FOG_ALPHA_ARGS_BYTES
        );
        this.device.queue.writeBuffer(argsReset, 0, FOG_ALPHA_ARGS_RESET.buffer, 0, FOG_ALPHA_ARGS_BYTES);
        const ovDispatchArgs = track(
          this.device.createBuffer({
            label: "FogView/alpha overflow dispatch",
            size: 16,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT,
          }),
          "FogView/alpha overflow dispatch",
          16
        );
        const mkUniform = (label: string, words: Uint32Array): GPUBuffer => {
          const buf = track(
            this.device.createBuffer({
              label,
              size: words.byteLength,
              usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
            }),
            label,
            words.byteLength
          );
          this.device.queue.writeBuffer(buf, 0, words.buffer, words.byteOffset, words.byteLength);
          return buf;
        };
        const cfgFull = mkUniform(
          "FogView/alpha cfg full",
          new Uint32Array([maxRays, maxFroxels, froxelVec4Base, maxBricks, 0, 0, overflowABase, 16])
        );
        const cfgOvAtoB = mkUniform(
          "FogView/alpha cfg ovAtoB",
          new Uint32Array([maxRays, maxFroxels, froxelVec4Base, maxBricks, 1, overflowABase, overflowBBase, 20])
        );
        const cfgOvBtoA = mkUniform(
          "FogView/alpha cfg ovBtoA",
          new Uint32Array([maxRays, maxFroxels, froxelVec4Base, maxBricks, 2, overflowBBase, overflowABase, 16])
        );
        const resetPass0ToA = mkUniform(
          "FogView/alpha reset p0->A",
          new Uint32Array([16, 20, 1, maxBricks])
        );
        const resetOvAtoB = mkUniform(
          "FogView/alpha reset A->B",
          new Uint32Array([16, 20, 0, maxBricks])
        );
        const resetOvBtoA = mkUniform(
          "FogView/alpha reset B->A",
          new Uint32Array([20, 16, 0, maxBricks])
        );
        const readbackSlots: FogAlphaReadbackSlot[] = [0, 1].map((idx) => ({
          buffer: track(
            this.device.createBuffer({
              label: `FogView/alpha telemetry readback ${idx}`,
              size: FOG_ALPHA_ARGS_BYTES,
              usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
            }),
            `FogView/alpha telemetry readback ${idx}`,
            FOG_ALPHA_ARGS_BYTES
          ),
          inFlight: false,
          pending: Promise.resolve(),
        }));
        const totalBytes =
          alphaTrace.byteLength +
          raysBytes +
          entriesBytes +
          stateBytes +
          4 * FOG_ALPHA_ARGS_BYTES +
          16 +
          3 * 32 +
          3 * 16;
        const prev = this.alphaQueue;
        this.alphaQueue = {
          alphaTrace,
          rays,
          entries,
          state,
          args,
          argsReset,
          ovDispatchArgs,
          cfgFull,
          cfgOvAtoB,
          cfgOvBtoA,
          resetPass0ToA,
          resetOvAtoB,
          resetOvBtoA,
          readbackSlots,
          maxRays,
          maxFroxels,
          directionalIncident,
          maxBricks,
          froxelVec4Base,
          bytes: totalBytes,
          handles,
          retired: false,
        };
        if (prev !== null) {
          this.destroyAlphaQueue(prev);
        }
      })
      .catch(() => {
        if (this.alphaQueueKey === key) {
          this.alphaQueueKey = "";
        }
      })
      .finally(() => {
        if (this.alphaQueuePending === pending) {
          this.alphaQueuePending = null;
        }
      });
    this.alphaQueuePending = pending;
    return null;
  }

  get evidence(): Readonly<{ bytes: number; roles: number; quality: FroxelFogQuality | null }> {
    return {
      bytes: this.allocatedFroxelBytes,
      roles: this.volumeSet !== null ? (this.volumeSet.rgbExtinction?5:3) : 0,
      quality: this.volumeSet?.quality ?? null,
    };
  }

  private getInjectPipeline(
    withShadows: boolean,
    withLocalLights: boolean,
    withSharedShadowVolume = false,
    withGiCoupling = false,
    withShadowCwbvh = false,
    withAlphaResolve = false,
    withWpo = false,
    partial = false,
    rgbExtinction=false,directionalIncident=false
  ): PreparedComputePipeline {
    const useVsm = withShadows && !withSharedShadowVolume;
    const maxStorage = (this.device.limits?.maxStorageBuffersPerShaderStage ?? 16) - Number(directionalIncident);
    const canGi = withGiCoupling && maxStorage >= 14;
    const shadowCwbvhStorage = 1 + (useVsm ? 1 : 0) + (withLocalLights ? 3 : 0) + 4;
    const canShadowCwbvh = !canGi && withShadowCwbvh && maxStorage >= shadowCwbvhStorage;
    const canAlphaResolve = canShadowCwbvh && withAlphaResolve && maxStorage >= shadowCwbvhStorage + 3;
    const key = `${useVsm}/${withLocalLights}/${withSharedShadowVolume}/${canGi}/${canShadowCwbvh}/${canAlphaResolve}/${canShadowCwbvh && withWpo}/${canShadowCwbvh && partial}/${rgbExtinction}/${directionalIncident}`;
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
          ...(rgbExtinction?[{binding:15,visibility:GPUShaderStage.COMPUTE,storageTexture:{access:"write-only" as const,format:"rgba16float" as const,viewDimension:"3d" as const}}]:[]),
          ...(directionalIncident?[{binding:16,visibility:GPUShaderStage.COMPUTE,buffer:{type:"storage" as const}}]:[]),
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
              { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: partial ? "storage" : "read-only-storage" } },
              { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
              ...core8WindLayout(withWpo),
            ],
          })
        );
        if (canAlphaResolve) {
          bindGroupLayouts.push(
            this.device.createBindGroupLayout({
              label: `FogView/InjectAlphaQueue ${key}`,
              entries: [
                { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
                { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
                { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
                { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
              ],
            })
          );
        }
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
              canShadowCwbvh,
              canAlphaResolve,
              canShadowCwbvh && withWpo,
              canShadowCwbvh && partial,rgbExtinction,directionalIncident
            ),
          }),
          entryPoint: "main",
        },
      });
      this.injectPipelines.set(key, pipeline);
    }
    return pipeline;
  }

  private getResolveAlphaPipeline(directionalIncident=false): PreparedComputePipeline {
    const existing=directionalIncident?this.resolveAlphaIncidentPipeline:this.resolveAlphaPipeline;
    if(existing)return existing;
    const pipeline=new PreparedComputePipeline(this.device, {
      label:directionalIncident?"FogView/ResolveAlphaIncident":"FogView/ResolveAlphaFroxels",
      layout:"auto",compute:{module:this.device.createShaderModule({code:directionalIncident?volumetricFogResolveAlphaWgsl(true):VOLUMETRIC_FOG_RESOLVE_ALPHA_WGSL}),entryPoint:"main"}
    });
    if(directionalIncident)this.resolveAlphaIncidentPipeline=pipeline;else this.resolveAlphaPipeline=pipeline;
    return pipeline;
  }

  private getResetAlphaStepPipeline(): PreparedComputePipeline {
    if (this.resetAlphaStepPipeline === null) {
      this.resetAlphaStepPipeline = new PreparedComputePipeline(this.device, {
        label: "FogView/ResetAlphaStep",
        layout: "auto",
        compute: {
          module: this.device.createShaderModule({ code: VOLUMETRIC_FOG_RESET_ALPHA_STEP_WGSL }),
          entryPoint: "main",
        },
      });
    }
    return this.resetAlphaStepPipeline;
  }

  private getIntegratePipeline(rgbExtinction=false): PreparedComputePipeline {
    const existing=rgbExtinction?this.integrateRgbPipeline:this.integratePipeline;
    if(existing)return existing;
    const p=new PreparedComputePipeline(this.device,{label:rgbExtinction?"FogView/Integrate RGB":"FogView/Integrate",layout:"auto",compute:{
      module:this.device.createShaderModule({code:volumetricFogIntegrateWgsl(rgbExtinction)}),entryPoint:"main"}});
    if(rgbExtinction)this.integrateRgbPipeline=p;else this.integratePipeline=p;
    return p;
  }

  async prepare(options?: {
    shadows?: boolean;
    localLights?: boolean;
    sharedShadowVolume?: boolean;
    giCoupling?: boolean;
    shadowCwbvh?: boolean;
    alphaResolve?: boolean;
    withWpo?: boolean;
    partial?: boolean;
    rgbExtinction?:boolean;
    directionalIncident?:boolean;
  }): Promise<void> {
    if (this.destroyed) {
      return;
    }
    const maxStorage = (this.device.limits?.maxStorageBuffersPerShaderStage ?? 16) - Number(!!options?.directionalIncident);
    const canGiLimit = maxStorage >= 14;
    const giOpt = Boolean(options?.giCoupling) && canGiLimit;
    const useVsmOpt = Boolean(options?.shadows) && !options?.sharedShadowVolume;
    const locOpt = Boolean(options?.localLights);
    const shvOpt = Boolean(options?.sharedShadowVolume);
    const shadowStorage = 1 + (useVsmOpt ? 1 : 0) + (locOpt ? 3 : 0) + 4;
    const scOpt = !giOpt && Boolean(options?.shadowCwbvh) && maxStorage >= shadowStorage;
    const alphaOpt = scOpt && Boolean(options?.alphaResolve) && maxStorage >= shadowStorage + 3;
    const mkKey = (s: boolean, l: boolean, sv: boolean, gi: boolean, sc: boolean, ar: boolean): string =>
      `${s ? 1 : 0}/${l ? 1 : 0}/${sv ? 1 : 0}/${gi ? 1 : 0}/${sc ? 1 : 0}/${ar ? 1 : 0}`;
    const combos: readonly (readonly [boolean, boolean, boolean, boolean, boolean, boolean, string])[] =
      options !== undefined
        ? [
            [useVsmOpt, locOpt, shvOpt, giOpt, scOpt, alphaOpt, mkKey(useVsmOpt, locOpt, shvOpt, giOpt, scOpt, alphaOpt)],
            ...(giOpt || scOpt
              ? [
                  [
                    useVsmOpt,
                    locOpt,
                    shvOpt,
                    false,
                    false,
                    false,
                    mkKey(useVsmOpt, locOpt, shvOpt, false, false, false),
                  ] as const,
                ]
              : []),
          ]
        : [
            [false, false, false, false, false, false, "0/0/0/0/0/0"],
            [false, true, false, false, false, false, "0/1/0/0/0/0"],
            [true, false, false, false, false, false, "1/0/0/0/0/0"],
            [true, true, false, false, false, false, "1/1/0/0/0/0"],
            [false, false, true, false, false, false, "0/0/1/0/0/0"],
            [false, true, true, false, false, false, "0/1/1/0/0/0"],
          ];
    await Promise.all([
      ...combos.map(([s, l, sv, gi, sc, ar]) => this.getInjectPipeline(s, l, sv, gi, sc, ar, sc && !!options?.withWpo, sc && !!options?.partial,!!options?.rgbExtinction,!!options?.directionalIncident).prepare()),
      this.getIntegratePipeline(!!options?.rgbExtinction).prepare(),
      ...(alphaOpt ? [this.getResolveAlphaPipeline(!!options?.directionalIncident).prepare(), this.getResetAlphaStepPipeline().prepare()] : []),
    ]);
    for (const [, , , , sc, , key] of combos) {
      this.preparedInjectKeys.add(`${key}/${Number(sc && !!options?.withWpo)}/${Number(sc && !!options?.partial)}/${Number(!!options?.rgbExtinction)}/${Number(!!options?.directionalIncident)}`);
    }
    if(options?.rgbExtinction)this.integrateRgbPrepared=true;else this.integratePrepared = true;
    if (alphaOpt) {
      if(options?.directionalIncident)this.resolveAlphaIncidentPrepared=true;else this.resolveAlphaPrepared = true;
    }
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

  private ensureVolumeSet(quality: FroxelFogQuality,rgbExtinction=false,directionalIncident=false,incidentBudgetBytes=0): FroxelTextureSet {
    if (this.volumeSet !== null && this.volumeSet.quality === quality&&this.volumeSet.rgbExtinction===rgbExtinction&&this.volumeSet.directionalIncident===directionalIncident) {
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
    const incidentLayout=directionalIncident?fogIncidentLayout(dims,incidentBudgetBytes):null;
    const incidentBuffer=incidentLayout?this.device.createBuffer({label:"Fog/current directional incident",size:incidentLayout.bytes,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC}):null;
    const totalBytes = oneBytes * (rgbExtinction?5:3)+(incidentLayout?.bytes??0);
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
    const makeSide=(label:string)=>this.device.createTexture({label:`FogView/${label} (${quality})`,size:[w,h,d],dimension:"3d",format:"rgba16float",usage});
    const extinction=rgbExtinction?makeSide("current RGB extinction"):null;
    const transmittance=rgbExtinction?makeSide("integrated RGB transmittance"):null;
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
      if(incidentBuffer&&incidentLayout)handles.push(this.accounting.created({kind:"buffer",category:"resident",owner:"FogView",bytes:incidentLayout.bytes,label:incidentBuffer.label},incidentBuffer));
      if(extinction&&transmittance)for(const texture of [extinction,transmittance])handles.push(this.accounting.created(
        {kind:"texture",category:"resident",owner:"FogView",bytes:oneBytes,label:texture.label},texture));
    }
    this.volumeSet = {
      quality,
      dims,
      scatterA,
      scatterB,
      integrated,rgbExtinction,directionalIncident,incidentBuffer,incidentLayout,extinction,transmittance,
      extinctionView:extinction?.createView({dimension:"3d"})??null,
      transmittanceView:transmittance?.createView({dimension:"3d"})??null,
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
    set.integrated.destroy();set.incidentBuffer?.destroy();set.extinction?.destroy();set.transmittance?.destroy();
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
      readonly directionalIncident?:boolean;
      readonly directionalIncidentBudgetBytes?:number;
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
    const volumeCount = Math.min(snapshot.volumes.length, MAX_LOCAL_VOLUMES);
    const rgbExtinction=fogUsesRgbExtinction(snapshot);
    let activeSet: FroxelTextureSet | null = null;
    const prior=this.volumeSet?.quality===quality&&this.volumeSet.rgbExtinction===rgbExtinction?this.volumeSet.incidentLayout:null;
    const reusable=prior?.bytes??0;
    const available=Math.max(0,Math.floor(options?.directionalIncidentBudgetBytes??0));
    const maxIncidentBytes=Math.min(96*1024*1024,this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize,available+reusable);
    // Never alter the camera producer's existing GI/visibility source just to
    // obtain one more binding. Missing noncamera publication is unresolved.
    const preserveSourceBindings=this.device.limits.maxStorageBuffersPerShaderStage>=15;
    const layout=fogIncidentLayout(grid,maxIncidentBytes);
    const directionalIncident=!!options?.directionalIncident&&fogUsesDirectionalIncident(snapshot)&&froxelEnabled&&preserveSourceBindings&&layout.cap>0&&layout.bytes<=maxIncidentBytes;
    if (froxelEnabled) activeSet=this.ensureVolumeSet(quality,rgbExtinction,directionalIncident,maxIncidentBytes);
    if(activeSet?.incidentBuffer&&activeSet.incidentLayout){const l=activeSet.incidentLayout;command.writeBuffer(activeSet.incidentBuffer,0,l.header.buffer,l.header.byteOffset,l.header.byteLength);command.gpu_encoder.clearBuffer(activeSet.incidentBuffer,l.cellBase*4,(l.eventBase-l.cellBase)*4);}
    const useFroxelHistory = this.historyValid && froxelEnabled && !lightningJump;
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
    const cloudsBsmEnabled = Boolean(scene.physical_environment?.weather?.snapshot().enabled);
    if (cloudsBsmEnabled) {
      flags |= FOG_FLAG_CLOUDS_BSM;
    }
    if (spatialFilterEnabled) {
      flags |= FOG_FLAG_SPATIAL_FILTER;
    }
    // Only strictly isotropic source scattering may be shared between camera
    // froxel injection and an independent physical world ray direction.
    if(!fogUsesDirectionalIncident(snapshot))flags|=FOG_FLAG_OFFAXIS_ISOTROPIC;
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
      pureAnalyticHeight: enabled && !froxelEnabled && fogUsesPureAnalyticHeight(snapshot, cloudsBsmEnabled),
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
      rgbExtinction,directionalIncident,incidentBuffer:activeSet?.incidentBuffer??null,scatterExtinctionView:activeSet?.extinctionView??null,integratedTransmittanceView:activeSet?.transmittanceView??null,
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
    encodeShadowCwbvhGroup?: (layout: GPUBindGroupLayout) => GPUBindGroup | null,
    alphaResolve?: FogAlphaResolveInputs
  ): "gi" | "inline" | "shared" | "none" | null {
    if (this.destroyed || !frame.enabled || !frame.froxelEnabled || this.volumeSet === null) {
      if (this.alphaQueue !== null) {
        this.retireAlphaQueue();
      }
      return null;
    }

    const withSharedShadowVolume = Boolean(frame.snapshot.height.shadows && sharedShadowVolume !== undefined);
    const withShadows = Boolean(frame.snapshot.height.shadows && !withSharedShadowVolume && vsm !== undefined);
    const withLocalLights = Boolean(
      frame.snapshot.height.localLighting &&
        frame.localLightCount > 0 &&
        localLightWork !== null
    );
    const maxStorage = (this.device.limits?.maxStorageBuffersPerShaderStage ?? 16) - Number(frame.directionalIncident);
    const withGiCoupling = Boolean(giCoupling !== undefined && maxStorage >= 14);
    const shadowStorage = 1 + (withShadows ? 1 : 0) + (withLocalLights ? 3 : 0) + 4;
    const hasAlphaCandidate =
      !withGiCoupling &&
      alphaResolve !== undefined &&
      (alphaResolve.hasMaskedMaterials || alphaResolve.coverageMaterials !== null);
    if (!hasAlphaCandidate || maxStorage < shadowStorage + 3) {
      this.retireAlphaQueue();
    }
    const coverage =
      !withGiCoupling &&
      alphaResolve !== undefined &&
      alphaResolve.coverageMaterials !== null &&
      alphaResolve.coverageMaterials.materials.hasCoverage &&
      alphaResolve.shadowQuery.shadowInlineReady &&
      maxStorage >= shadowStorage + 3
        ? alphaResolve.coverageMaterials
        : null;
    const alphaQueueReady = coverage !== null ? this.ensureAlphaQueue(coverage.materials.capacity,alphaResolve!.shadowQuery.hasWindGeometry,alphaResolve!.shadowQuery.hasMissingSubtrees,frame.directionalIncident) : null;
    let wantAlphaResolve = Boolean(
      coverage !== null &&
        alphaQueueReady !== null &&
        encodeShadowCwbvhGroup !== undefined
    );
    const shadowQuery = alphaResolve?.shadowQuery;
    const withWpo = shadowQuery?.hasWindGeometry === true;
    const partial = shadowQuery?.hasMissingSubtrees === true;
    if (withWpo && (!shadowQuery!.wpoAuxiliaryReady || shadowQuery!.windBindings(command) === undefined)) return null;
    let shadowCwbvhProbeGroup: GPUBindGroup | null = null;
    let wantShadowCwbvh = Boolean(
      !withGiCoupling &&
        (withLocalLights || !withSharedShadowVolume || wantAlphaResolve) &&
        encodeShadowCwbvhGroup !== undefined &&
        maxStorage >= shadowStorage
    );
    if (wantShadowCwbvh) {
      const probePipe = this.getInjectPipeline(
        withShadows,
        withLocalLights,
        withSharedShadowVolume,
        false,
        true,
        wantAlphaResolve, withWpo, partial,frame.rgbExtinction,frame.directionalIncident
      );
      if (probePipe.isPrepared) {
        const giGroupIdx = withShadows || withLocalLights || withSharedShadowVolume ? 2 : 1;
        shadowCwbvhProbeGroup = encodeShadowCwbvhGroup!(probePipe.requirePrepared().getBindGroupLayout(giGroupIdx));
        if (shadowCwbvhProbeGroup === null) {
          if (shadowQuery !== undefined) return null;
          wantShadowCwbvh = false;
          wantAlphaResolve = false;
        }
      }
    } else {
      wantAlphaResolve = false;
    }

    const needsExactAuthoredVisibility = withLocalLights &&
      localLightWork?.request.publication.hasShadowedAuthoredRadiometry === true;
    if (needsExactAuthoredVisibility && (!wantShadowCwbvh || (hasAlphaCandidate && !wantAlphaResolve))) {
      throw new Error("UNRESOLVED_AUTHORED_FOG_VISIBILITY: source demands exact sampled Core8/alpha, no SDF or unshadowed substitution");
    }

    const key = `${withShadows ? 1 : 0}/${withLocalLights ? 1 : 0}/${withSharedShadowVolume ? 1 : 0}/${withGiCoupling ? 1 : 0}/${wantShadowCwbvh ? 1 : 0}/${wantAlphaResolve ? 1 : 0}/${Number(wantShadowCwbvh && withWpo)}/${Number(wantShadowCwbvh && partial)}/${Number(frame.rgbExtinction)}/${Number(frame.directionalIncident)}`;
    if (
      !this.preparedInjectKeys.has(key) ||
      !(frame.rgbExtinction?this.integrateRgbPrepared:this.integratePrepared) ||
      (wantAlphaResolve && !(frame.directionalIncident?this.resolveAlphaIncidentPrepared:this.resolveAlphaPrepared))
    ) {
      if (!this.pendingInjectKeys.has(key)) {
        this.pendingInjectKeys.add(key);
        const task = this.prepare({
          shadows: withShadows,
          localLights: withLocalLights,
          sharedShadowVolume: withSharedShadowVolume,
          giCoupling: withGiCoupling,
          shadowCwbvh: wantShadowCwbvh,
          alphaResolve: wantAlphaResolve,
          withWpo, partial,rgbExtinction:frame.rgbExtinction,directionalIncident:frame.directionalIncident,
        })
          .catch(() => undefined)
          .finally(() => {
            this.pendingInjectKeys.delete(key);
            this.pendingInjectTasks.delete(task);
          });
        this.pendingInjectTasks.add(task);
      }
      return null;
    }
    const injectPipe = this.getInjectPipeline(
      withShadows,
      withLocalLights,
      withSharedShadowVolume,
      withGiCoupling,
      wantShadowCwbvh,
      wantAlphaResolve, withWpo, partial,frame.rgbExtinction,frame.directionalIncident
    ).requirePrepared();
    if (needsExactAuthoredVisibility && shadowCwbvhProbeGroup === null) {
      throw new Error("UNRESOLVED_AUTHORED_FOG_VISIBILITY: actual Core8 visibility binding missing");
    }
    const integratePipe = this.getIntegratePipeline(frame.rgbExtinction).requirePrepared();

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
        ...(frame.rgbExtinction?[{binding:15,resource:set.extinctionView!}]:[]),
        ...(frame.directionalIncident?[{binding:16,resource:{buffer:set.incidentBuffer!}}]:[]),
      ],
    });

    let group1: GPUBindGroup | null = null;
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
      group1 = this.bindGroups.create(this.device, {
        layout: injectPipe.getBindGroupLayout(1),
        entries: group1Entries,
      });
    }

    const giGroupIdx = withShadows || withLocalLights || withSharedShadowVolume ? 2 : 1;
    let giGroup: GPUBindGroup | null = null;
    if (withGiCoupling && giCoupling !== undefined) {
      giGroup = this.bindGroups.create(this.device, {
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
    }

    if (
      wantAlphaResolve &&
      alphaQueueReady !== null &&
      coverage !== null &&
      alphaResolve !== undefined &&
      wantShadowCwbvh &&
      shadowCwbvhProbeGroup !== null
    ) {
      const feedback = coverage.acquireVtQueryFeedback(command);
      const resolvePipe = this.getResolveAlphaPipeline(frame.directionalIncident).requirePrepared();
      const resetStepPipe = this.getResetAlphaStepPipeline().requirePrepared();
      const resolveGroup = this.bindGroups.create(this.device, {
        layout: resolvePipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.parametersBuffer } },
          { binding: 1, resource: { buffer: alphaQueueReady.entries } },
          { binding: 2, resource: { buffer: alphaQueueReady.state } },
          { binding: 3, resource: { buffer: alphaQueueReady.args } },
          { binding: 4, resource: { buffer: alphaQueueReady.cfgFull, offset: 0, size: 16 } },
          { binding: 5, resource: writeCurrentView },
          ...(frame.directionalIncident?[{binding:6,resource:{buffer:set.incidentBuffer!}}]:[]),
        ],
      });
      const alphaLayout = injectPipe.getBindGroupLayout(giGroupIdx + 1);
      const mkAlphaGroup = (cfgBuf: GPUBuffer) =>
        this.bindGroups.create(this.device, {
          layout: alphaLayout,
          entries: [
            { binding: 0, resource: { buffer: alphaQueueReady.rays } },
            { binding: 1, resource: { buffer: alphaQueueReady.entries } },
            { binding: 2, resource: { buffer: alphaQueueReady.args } },
            { binding: 3, resource: { buffer: cfgBuf } },
          ],
        });
      const alphaGroupFull = mkAlphaGroup(alphaQueueReady.cfgFull);
      const overflowPasses = this.alphaOverflowPasses;
      const alphaGroupOvAtoB = overflowPasses > 0 ? mkAlphaGroup(alphaQueueReady.cfgOvAtoB) : null;
      const alphaGroupOvBtoA = overflowPasses > 1 ? mkAlphaGroup(alphaQueueReady.cfgOvBtoA) : null;
      const mkResetGroup = (stepCfgBuf: GPUBuffer) =>
        this.bindGroups.create(this.device, {
          layout: resetStepPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: alphaQueueReady.args } },
            { binding: 1, resource: { buffer: alphaQueueReady.ovDispatchArgs } },
            { binding: 2, resource: { buffer: stepCfgBuf } },
          ],
        });
      const resetGroupPass0ToA = overflowPasses > 0 ? mkResetGroup(alphaQueueReady.resetPass0ToA) : null;
      const resetGroupOvAtoB = overflowPasses > 2 ? mkResetGroup(alphaQueueReady.resetOvAtoB) : null;
      const resetGroupOvBtoA = overflowPasses > 1 ? mkResetGroup(alphaQueueReady.resetOvBtoA) : null;

      command.copyBufferToBuffer(
        alphaQueueReady.argsReset,
        0,
        alphaQueueReady.args,
        0,
        FOG_ALPHA_ARGS_BYTES
      );
      coverage.materials.resetGatedDispatchArgs(command);

      // Single fused compute pass: Pass 0 full-grid InjectAndScatter -> Core8AlphaTrace (0 B state clear) ->
      // ResolveAlphaFroxels, followed strictly on-demand by GPU-indirect overflow brick re-entry when Pass 0 overflows.
      const injectPass = beginNativeComputePass(command.gpu_encoder, 346, {
        label: "FogView/InjectAndScatter",
      });
      injectPass.setPipeline(injectPipe);
      injectPass.setBindGroup(0, group0);
      if (group1 !== null) {
        injectPass.setBindGroup(1, group1);
      }
      injectPass.setBindGroup(giGroupIdx, shadowCwbvhProbeGroup);
      injectPass.setBindGroup(giGroupIdx + 1, alphaGroupFull);
      injectPass.dispatchWorkgroups(
        Math.ceil(gx / 4),
        Math.ceil(gy / 4),
        Math.ceil(gz / 4)
      );

      let allTraced = alphaQueueReady.alphaTrace.encode(
        command,
        alphaResolve.shadowQuery,
        coverage.materials,
        alphaQueueReady.rays,
        alphaQueueReady.state,
        alphaQueueReady.maxRays,
        alphaQueueReady.args,
        feedback,
        { optics: alphaResolve.shadowOptics, smoothNormals: false },
        { sharedPass: injectPass, skipMaterialsReset: true }
      );
      if (allTraced) {
        injectPass.setPipeline(resolvePipe);
        injectPass.setBindGroup(0, resolveGroup);
        injectPass.dispatchWorkgroupsIndirect(alphaQueueReady.args, FOG_ALPHA_FROXEL_ARGS_OFFSET);
      }

      for (let ov = 0; ov < overflowPasses && allTraced; ov++) {
        const readA = (ov & 1) === 0;
        const resetGroup = ov === 0 ? resetGroupPass0ToA! : readA ? resetGroupOvAtoB! : resetGroupOvBtoA!;
        injectPass.setPipeline(resetStepPipe);
        injectPass.setBindGroup(0, resetGroup);
        injectPass.dispatchWorkgroups(1);

        injectPass.setPipeline(injectPipe);
        injectPass.setBindGroup(0, group0);
        if (group1 !== null) {
          injectPass.setBindGroup(1, group1);
        }
        injectPass.setBindGroup(giGroupIdx, shadowCwbvhProbeGroup);
        injectPass.setBindGroup(giGroupIdx + 1, readA ? alphaGroupOvAtoB! : alphaGroupOvBtoA!);
        injectPass.dispatchWorkgroupsIndirect(alphaQueueReady.ovDispatchArgs, 0);

        const ovTraced = alphaQueueReady.alphaTrace.encode(
          command,
          alphaResolve.shadowQuery,
          coverage.materials,
          alphaQueueReady.rays,
          alphaQueueReady.state,
          alphaQueueReady.maxRays,
          alphaQueueReady.args,
          feedback,
          { optics: alphaResolve.shadowOptics, smoothNormals: false },
          { sharedPass: injectPass, skipMaterialsReset: true }
        );
        if (ovTraced) {
          injectPass.setPipeline(resolvePipe);
          injectPass.setBindGroup(0, resolveGroup);
          injectPass.dispatchWorkgroupsIndirect(alphaQueueReady.args, FOG_ALPHA_FROXEL_ARGS_OFFSET);
        } else {
          allTraced = false;
        }
      }
      injectPass.end();

      // Non-blocking 112-byte async demand telemetry: keeps overflowPasses = 0 on sparse/zero-pending frames
      // and scales immediately to exact brick demand on 100% alpha-canopy overflow frames (zero GPU->CPU stall).
      const readSlot = alphaQueueReady.readbackSlots.find((s) => !s.inFlight);
      if (readSlot !== undefined) {
        readSlot.inFlight = true;
        command.copyBufferToBuffer(alphaQueueReady.args, 0, readSlot.buffer, 0, FOG_ALPHA_ARGS_BYTES);
        const queueRef = alphaQueueReady;
        const encodedOv = overflowPasses;
        readSlot.pending = command.gpuDone
          .then(async () => {
            if (this.destroyed || queueRef.retired) {
              return;
            }
            await readSlot.buffer.mapAsync(GPUMapMode.READ);
            try {
              if (this.destroyed || queueRef.retired) {
                return;
              }
              const w = new Uint32Array(readSlot.buffer.getMappedRange());
              const pass0Rays = encodedOv === 0 ? w[3]! : w[24]!;
              const pass0Froxels = encodedOv === 0 ? w[15]! : w[25]!;
              const pass0OvBricks = encodedOv === 0 ? w[16]! : w[26]!;
              const lastOutWord = encodedOv === 0 ? 16 : (encodedOv & 1) === 1 ? 20 : 16;
              const remainingOvBricks = w[lastOutWord]!;
              this.alphaLastPendingRays = pass0Rays;
              this.alphaLastOverflowBricks = pass0OvBricks;
              this.alphaLastRemainingOverflowBricks = remainingOvBricks;
              if (pass0OvBricks === 0 && remainingOvBricks === 0) {
                if (this.alphaOverflowPasses > 0) {
                  this.alphaZeroOverflowStreak++;
                  if (this.alphaZeroOverflowStreak >= 4) {
                    this.alphaOverflowPasses = 0;
                    this.alphaZeroOverflowStreak = 0;
                  }
                }
              } else {
                this.alphaZeroOverflowStreak = 0;
                const byCounts =
                  Math.max(
                    Math.ceil(pass0Rays / Math.max(1, queueRef.maxRays)),
                    Math.ceil(pass0Froxels / Math.max(1, queueRef.maxFroxels))
                  ) - 1;
                const extraFromRemaining =
                  remainingOvBricks > 0
                    ? Math.max(1, Math.ceil(remainingOvBricks / Math.max(1, Math.floor(queueRef.maxFroxels / 64))))
                    : 0;
                const target = Math.max(
                  1,
                  byCounts,
                  remainingOvBricks > 0 ? encodedOv + extraFromRemaining : encodedOv
                );
                this.alphaOverflowPasses = Math.min(FOG_ALPHA_MAX_OVERFLOW_PASSES, target);
              }
            } finally {
              readSlot.buffer.unmap();
            }
          })
          .catch(() => undefined)
          .finally(() => {
            readSlot.inFlight = false;
          });
      }

      this.alphaTelemetry = {
        active: allTraced,
        maxRays: alphaQueueReady.maxRays,
        maxFroxels: alphaQueueReady.maxFroxels,
        scratchBytes: alphaQueueReady.bytes,
        encodedOverflowPasses: overflowPasses,
        lastPendingRays: this.alphaLastPendingRays,
        lastOverflowBricks: this.alphaLastOverflowBricks,
        lastRemainingOverflowBricks: this.alphaLastRemainingOverflowBricks,
        encodedComputePasses: 2,
      };
    } else {
      const injectPass = beginNativeComputePass(command.gpu_encoder, 346, {
        label: "FogView/InjectAndScatter",
      });
      injectPass.setPipeline(injectPipe);
      injectPass.setBindGroup(0, group0);
      if (group1 !== null) {
        injectPass.setBindGroup(1, group1);
      }
      if (giGroup !== null) {
        injectPass.setBindGroup(giGroupIdx, giGroup);
      } else if (wantShadowCwbvh && shadowCwbvhProbeGroup !== null) {
        injectPass.setBindGroup(giGroupIdx, shadowCwbvhProbeGroup);
      }
      injectPass.dispatchWorkgroups(Math.ceil(gx / 4), Math.ceil(gy / 4), Math.ceil(gz / 4));
      injectPass.end();
      this.alphaTelemetry = {
        active: false,
        maxRays: this.alphaQueue?.maxRays ?? 0,
        maxFroxels: this.alphaQueue?.maxFroxels ?? 0,
        scratchBytes: this.alphaQueue?.bytes ?? 0,
        encodedOverflowPasses: 0,
        lastPendingRays: 0,
        lastOverflowBricks: 0,
        lastRemainingOverflowBricks: 0,
        encodedComputePasses: 2,
      };
    }

    const integrateGroup = this.bindGroups.create(this.device, {
      layout: integratePipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.parametersBuffer } },
        { binding: 1, resource: writeCurrentView },
        { binding: 2, resource: set.integratedView },
        ...(frame.rgbExtinction?[{binding:3,resource:set.extinctionView!},{binding:4,resource:set.transmittanceView!}]:[]),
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
    return withGiCoupling ? "gi" : wantShadowCwbvh && shadowCwbvhProbeGroup !== null ? "inline" : withSharedShadowVolume ? "shared" : "none";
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
    this.retireAlphaQueue(gpuDone);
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
    this.retireAlphaQueue();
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

import { beginNativeComputePass, beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import { NATIVE_SURFACE_DEBUG_WORDS } from "../../debug/NativeSurfaceDebug.js";
import {
  PHYSICAL_LIGHTING_DIAGNOSTICS,
  type PhysicalLightingDiagnostic
} from "../environment/PhysicalEnvironmentState.js";
import { VSM_PROJECTION_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import { sssrReceiverStride, type SssrLobeCount } from "../reflections/SssrAbi.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import { recordNativeFact } from "../../devtools/NativeScopes.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { resolveGpuEncoder } from "../../framegraph/FrameGraph.js";
import type { GpuNativeMaterialPublication } from "../../gpu/GpuNativeMaterialPublication.js";
import { VIEW_GEOMETRY_CONTROL_OFFSETS } from "../../gpu/ViewGeometryAbi.js";
import {
  NATIVE_LOCAL_CONTACT_SHADOW_BINDING,
  NATIVE_SURFACE_SETTINGS_BYTES
} from "../../shaders/native/native_surface.js";
import { SURFACE_WEATHER_UNIFORM_BYTES } from "../../shaders/atmosphere/precipitation.js";
import {
  NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING,
  NATIVE_SURFACE_WEATHER_UNIFORM_BINDING
} from "../../shaders/native/native_surface_weather.js";
import {
  CANOPY_VOLUME_HEADER_WORDS,
  NATIVE_CANOPY_VOLUME_BINDING
} from "../../shaders/foliage/foliage_optics.js";
import { FINAL_PIXEL_LIGHTING_RANGES_BYTES } from "../../gpu/FinalPixelAbi.js";
import { PACKED_CAMERA_TYPE } from "../../shaders/packed_camera.js";
import { NativeExecutionBins, type NativeMicroDispatchArgs } from "./NativeExecutionBins.js";
import { NativeExecutionTiles, type NativeExecutionTileFrame } from "./NativeExecutionTiles.js";
import { OpaqueDeferredLightingPass } from "../lighting/OpaqueDeferredLightingPass.js";
import {
  NATIVE_GI_OCT_BINDING,
  NATIVE_GI_PROBE_GEOM_BINDING,
  OPAQUE_DEFERRED_EXT_STRIDE_BYTES,
  OPAQUE_DEFERRED_FAST_STRIDE_BYTES,
  OPAQUE_DEFERRED_LOCAL_DIRECT_BYTES,
  OPAQUE_DEFERRED_RT0_BINDING,
  OPAQUE_DEFERRED_RT0_FORMAT,
  OPAQUE_DEFERRED_RT1_BINDING,
  OPAQUE_DEFERRED_RT1_FORMAT,
  OPAQUE_DEFERRED_RT2_BINDING,
  OPAQUE_DEFERRED_RT2_FORMAT,
  OPAQUE_DEFERRED_RT3_BINDING,
  OPAQUE_DEFERRED_RT3_FORMAT
} from "../../shaders/opaque_deferred_lighting.js";
import {
  createLtcGgxLutData,
  LTC_GGX_LUT_BYTES,
  LTC_GGX_TEX_DIM,
  LTC_GGX_TEX_LAYERS,
  NATIVE_LTC_LUT_BINDING,
  NATIVE_LTC_LUT_SAMPLER_BINDING
} from "../../shaders/ltc_ggx.js";
import { NATIVE_LOCAL_VSM_SAMPLER_BINDING } from "../../shaders/vsm/vsm_local_sampling.js";
import { GI_SCREEN_PROBE_GEOMETRY_BYTES } from "../../shaders/gi/gi_screen_probe.js";
import type { GlobalWindBindings } from "../foliage/GlobalWindField.js";
import type {
  OpaqueDeferredLightingDescriptorProfile
} from "../../gpu/AppearanceProgramRegistry.js";

export interface NativeSurfaceGeometry {
  readonly completion: GPUBuffer;
  readonly residentClusters: GPUBuffer;
  readonly instances: GPUBuffer;
  readonly sourceInstances?: GPUBuffer;
  readonly banks: readonly GPUBuffer[];
}

export interface NativeSurfaceRoute {
  readonly programIndex: number;
  readonly bindingSet: number;
  readonly materialEntries: readonly GPUBindGroupEntry[];
  /** Validated dynamic/nonlocal inputs in native program input order; geometry slots are ignored. */
  readonly frameInputs: Float32Array<ArrayBuffer>;
  readonly unlit: boolean;
}

export interface NativeSurfaceFrame {
  readonly diagnostic?: { readonly mode: number; readonly source: number; readonly borders: boolean };
  readonly virtualFeedback?: GPUBuffer;
  readonly reflections?: {
    readonly receivers: GPUBuffer;
    readonly maxAlpha: number;
    readonly lobeCount: SssrLobeCount;
  };
  readonly width: number;
  readonly height: number;
  readonly generation: number;
  /** Production queue generation is GPU-authored; no CPU control readback. */
  readonly generationSource?: GPUBuffer;
  readonly frameIndex: number;
  /** Selected lobe only; reuses the existing view uniform, not a sidecar. */
  readonly lightingDiagnostic?: PhysicalLightingDiagnostic;
  /** 0..1 screen-AO weight on GI diffuse (settings word 5); 0 or absent = none. */
  readonly giContactOcclusion?: number;
  readonly giWorldCandidate?: boolean;
  readonly cameraPosition: readonly [number, number, number];
  /** GPU radiometry product; COPY_SRC enables a 4-byte GPU copy into frame uniforms. */
  readonly preExposure: GPUBuffer;
  readonly viewMatrix: ArrayLike<number>;
  /** Current jittered GPU camera publication, copied into the Native uniform. */
  readonly camera: GPUBuffer;
  /** Optional FrameGraph-owned final HDR. Surface never destroys a borrowed output. */
  readonly output?: GPUTexture;
  readonly visibility: GPUTexture;
  readonly depth: GPUTexture;
  /** Shared UnifiedDepthPyramid (`rg32float`) for half-res ContactAO bilateral upsample in Pass 2B. */
  readonly depthPyramid?: GPUTexture;
  /** Optional sun BendSSS screen-space shadow mask consumed in Pass 2B. */
  readonly bendSssMask?: GPUTexture;
  /** True when directional VSM sun shadows are active for this frame. */
  readonly hasActiveSunShadows?: boolean;
  /** Optional provider-owned pre-exposed HDR initialization image. Default is black. */
  readonly background?: GPUTexture;
  readonly geometry: NativeSurfaceGeometry;
  readonly publication: GpuNativeMaterialPublication;
  /** Lighting group entries use native_surface.ts bindings 0..11, including real AO and VSM. */
  readonly lightingEntries: readonly GPUBindGroupEntry[];
  /** Unique (programIndex, bindingSet) resources, never one route per material instance. */
  readonly routes: readonly NativeSurfaceRoute[];
  /** Demanded Temporal input. Owned by the Aux owner, not by NativeSurface. */
  readonly reactive?: GPUTexture;
  /** Whether temporal anti-aliasing / reconstruction is active this frame. */
  readonly temporalActive?: boolean;
  /** Texture LOD bias in mips (log2 internal / output width when upscaling, else 0):
   * materials pick the mip of the output pixel footprint, not the internal one. */
  readonly mipBias?: number;
  /** Temporal owns production Seed outputs and successful-submit view roles. */
  readonly temporal?: {
    readonly seed: GPUTexture;
    readonly identity: GPUTexture;
    readonly viewBuffer: GPUBuffer;
  };
  /** Global dual-frame wind field bindings consumed only by wind-animated bins. */
  /** When false, skip allocating the 16 B/px RT3 extended attachment (bind 1x1 dummy). Defaults to true. */
  readonly hasDeferredExtended?: boolean;
  readonly wind?: GlobalWindBindings;
  /** CPU-known flag: false skips Pass 2A local-light dispatch completely (0.00 ms). */
  readonly hasActiveLocalLightWork?: boolean;
  /** CPU-known flag: false selects the zero-VSM Pass 2A pipeline (eliminates dead PCSS VGPR bloat). */
  readonly hasActiveLocalShadows?: boolean;
  /** CPU-known flag: false selects the zero-contact-shadow Pass 2A pipeline. */
  readonly hasActiveLocalContactShadows?: boolean;
  /** CPU-known flag: false omits Point/Spot/Directional BRDF code from Pass 2A. */
  readonly hasActivePunctualLights?: boolean;
  /** CPU-known flag: false omits RectAreaLight LTC code and LUT bindings from Pass 2A. */
  readonly hasActiveRectAreaLights?: boolean;
  /** Optional Scheme 2B indirect micro-tri dispatch args for 0.00 ms auto-skip when micro_written == 0. */
  readonly microDispatch?: NativeMicroDispatchArgs;
}

export interface NativeSurfaceDeferredResolveInput {
  readonly lightingEntries?: readonly GPUBindGroupEntry[];
  readonly depthPyramid?: GPUTexture;
  readonly bendSssMask?: GPUTexture;
  readonly hasActiveSunShadows?: boolean;
  readonly hasActiveLocalLightWork?: boolean;
  readonly hasActiveLocalShadows?: boolean;
  readonly hasActiveLocalContactShadows?: boolean;
  readonly reflectionReceivers?: GPUBuffer;
  readonly reflectionLobeCount?: SssrLobeCount;
  readonly reflectionMaxAlpha?: number;
}

export interface NativeSurfaceGraphProducts {
  readonly hdr: ResourceId;
  /** Written resource version, suitable for the subsequent Temporal read. */
  readonly reactive?: ResourceId;
  readonly seed?: ResourceId;
  readonly identity?: ResourceId;
}

interface RouteState {
  readonly pipeline: GPUComputePipeline;
  readonly groups: readonly GPUBindGroup[];
  readonly constants: GPUBuffer;
  readonly inputs: GPUBuffer;
  readonly feedback?: { readonly layout: GPUBindGroupLayout; readonly entries: readonly GPUBindGroupEntry[] };
}

export interface DeferredGbufSet {
  readonly rt0: GPUTexture;
  readonly rt1: GPUTexture;
  readonly rt2: GPUTexture;
  readonly rt3: GPUTexture | null;
  readonly rt0View: GPUTextureView;
  readonly rt1View: GPUTextureView;
  readonly rt2View: GPUTextureView;
  readonly rt3View: GPUTextureView;
}

interface ExtentState {
  readonly geometry: NativeSurfaceGeometry;
  readonly visibility: GPUTexture;
  readonly depth: GPUTexture;
  readonly deferredProfile?: OpaqueDeferredLightingDescriptorProfile;
  readonly deferredGbuf?: DeferredGbufSet;
  readonly deferredLocalDirect?: GPUTexture;
  readonly deferredLightingEntries: readonly GPUBindGroupEntry[];
  readonly allocation: ExtentAllocation;
  readonly width: number;
  readonly height: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly bins: NativeExecutionBins;
  readonly hdr: GPUTexture;
  readonly ownsHdr: boolean;
  readonly settings: GPUBuffer;
  readonly shadingView: GPUBuffer;
  readonly preExposure: GPUBuffer;
  readonly camera: GPUBuffer;
  readonly resources: GPUBuffer[];
  readonly generationSource?: GPUBuffer;
  readonly routes: RouteState[];
  readonly identity: readonly unknown[];
  readonly background: GPUTexture | undefined;
  readonly reactive: GPUTexture | undefined;
  readonly reflectionReceivers?: GPUBuffer;
  readonly reflectionBytes: number;
  readonly reflectionLobeCount?: SssrLobeCount;
  /** When false, skip allocating the 16 B/px RT3 extended attachment (bind 1x1 dummy). Defaults to true. */
  readonly hasDeferredExtended?: boolean;
  readonly wind?: GlobalWindBindings;
}

/** Storage depends on extent/code, while frame products are late-bound. References
 * include submitted binding snapshots until their actual completion fences. */
interface ExtentAllocation {
  readonly deferredGbuf?: DeferredGbufSet;
  readonly deferredLocalDirect?: GPUTexture;
  readonly width: number;
  readonly height: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly borrowedOutput: boolean;
  readonly bins: NativeExecutionBins;
  readonly settings: GPUBuffer;
  readonly shadingView: GPUBuffer;
  readonly resources: GPUBuffer[];
  readonly routeBuffers: ReadonlyArray<Readonly<{ constants: GPUBuffer; inputs: GPUBuffer }>>;
  readonly ownedHdr: GPUTexture | null;
  lastDeferredFrameIndex: number;
  references: number;
}

/**
 * Native opaque production owner. It borrows
 * Geometry/material/Lighting resources, owns HDR/execution scratch and submits
 * nothing. RendererCore owns lifecycle; FrameProgram binds the macro products.
 * Publication readiness/commit is independent; aborting a frame cannot publish
 * a candidate or advance Temporal history. Stable resource identities reuse
 * pipelines, groups and scratch. Resize/rebind retires against the last fence.
 */
export class NativeSurface {
  private readonly bindGroups = new GpuBindGroupCache();
  readonly tiles: NativeExecutionTiles;
  deferredLighting: OpaqueDeferredLightingPass;
  private gbufferEncoded = false;
  private currentFrameIndex = -1;
  private currentReflectionMaxAlpha = 0;
  private currentHasActiveSunShadows = false;
  private currentDepthPyramid: GPUTexture | undefined;
  private currentBendSssMask: GPUTexture | undefined;
  private currentHasActiveLocalLightWork = true;
  private currentHasActiveLocalShadows = true;
  private currentHasActiveLocalContactShadows = true;
  private currentHasActivePunctualLights = true;
  private currentHasActiveRectAreaLights = true;
  private currentMicroDispatch: NativeMicroDispatchArgs | undefined;
  private stagedDeferredGbuf: {
    readonly width: number;
    readonly height: number;
    readonly hasExtended: boolean;
    readonly gbuf: DeferredGbufSet;
  } | null = null;
  private scheme2bClearedFrameIndex = -1;
  private dummyDeferredRt3: GPUTexture | null = null;
  private dummyDeferredRt3View: GPUTextureView | null = null;
  get ready(): Promise<void> {
    return this.tiles.ready;
  }
  get solarSampler(): GPUSampler {
    return this.deferredLighting.solarSampler;
  }
  /** Split Unified MRT `RT2` (`rg32uint`, 8 B/px: mapped normal + flags/geom_oct8/frame_tag) for ContactAO & GI. */
  get preparedDeferredGbuf(): GPUTexture | undefined {
    return this.preparedState?.deferredGbuf?.rt2;
  }
  get preparedDeferredRt2(): GPUTexture | undefined {
    return this.preparedState?.deferredGbuf?.rt2;
  }
  get preparedDeferredMrt(): DeferredGbufSet | undefined {
    return this.preparedState?.deferredGbuf;
  }
  get neutralSurfaceWeatherGpuBuffers(): readonly [GPUBuffer, GPUBuffer] {
    void this.neutralSurfaceWeatherEntries;
    return [this.neutralSurfaceWeatherBuffers![0]!, this.neutralSurfaceWeatherBuffers![1]!];
  }
  get neutralCanopyVolumeGpuBuffer(): GPUBuffer {
    void this.neutralCanopyVolumeEntry;
    return this.neutralCanopyVolumeBuffer!;
  }
  private allocateDeferredGbufSet(width: number, height: number, hasExtended: boolean): DeferredGbufSet {
    const mrtUsage =
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.COPY_SRC;
    const rt0 = this.device.createTexture({
      label: "NativeSurface/SplitMRT RT0 diffuse+occ",
      size: [width, height],
      format: OPAQUE_DEFERRED_RT0_FORMAT,
      usage: mrtUsage
    });
    const rt1 = this.device.createTexture({
      label: "NativeSurface/SplitMRT RT1 f0+rough",
      size: [width, height],
      format: OPAQUE_DEFERRED_RT1_FORMAT,
      usage: mrtUsage
    });
    const rt2 = this.device.createTexture({
      label: "NativeSurface/SplitMRT RT2 normal+flags",
      size: [width, height],
      format: OPAQUE_DEFERRED_RT2_FORMAT,
      usage: mrtUsage
    });
    const rt3 = hasExtended
      ? this.device.createTexture({
          label: "NativeSurface/SplitMRT RT3 extended",
          size: [width, height],
          format: OPAQUE_DEFERRED_RT3_FORMAT,
          usage: mrtUsage
        })
      : null;
    this.track(rt0, "texture", width * height * 4);
    this.track(rt1, "texture", width * height * 4);
    this.track(rt2, "texture", width * height * 8);
    if (rt3 !== null) {
      this.track(rt3, "texture", width * height * OPAQUE_DEFERRED_EXT_STRIDE_BYTES);
    }
    return {
      rt0,
      rt1,
      rt2,
      rt3,
      rt0View: createNativeTextureView(rt0),
      rt1View: createNativeTextureView(rt1),
      rt2View: createNativeTextureView(rt2),
      rt3View: rt3 !== null ? createNativeTextureView(rt3) : this.obtainDummyDeferredRt3View()
    };
  }
  private releaseDeferredGbufSet(gbuf: DeferredGbufSet): void {
    this.releaseResource(gbuf.rt0);
    this.releaseResource(gbuf.rt1);
    this.releaseResource(gbuf.rt2);
    if (gbuf.rt3 !== null) {
      this.releaseResource(gbuf.rt3);
    }
  }
  /** Pre-acquire the Split Unified MRT target set before Visibility/Scheme 2B runs; adopted by `createState`. */
  acquireDeferredMrt(
    width: number,
    height: number,
    hasExtended: boolean,
    frameIndex: number
  ): { readonly mrt: DeferredGbufSet; readonly needsRt2Clear: boolean } {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot acquire Split MRT after teardown");
    }
    const activeAlloc = this.state?.allocation;
    if (
      activeAlloc !== undefined &&
      activeAlloc.deferredGbuf !== undefined &&
      activeAlloc.width === width &&
      activeAlloc.height === height &&
      (activeAlloc.deferredGbuf.rt3 !== null) === hasExtended
    ) {
      const last = activeAlloc.lastDeferredFrameIndex;
      const needsRt2Clear = last < 0 || frameIndex <= last || (frameIndex >>> 7) !== (last >>> 7);
      return { mrt: activeAlloc.deferredGbuf, needsRt2Clear };
    }
    if (
      this.stagedDeferredGbuf !== null &&
      this.stagedDeferredGbuf.width === width &&
      this.stagedDeferredGbuf.height === height &&
      this.stagedDeferredGbuf.hasExtended === hasExtended
    ) {
      return { mrt: this.stagedDeferredGbuf.gbuf, needsRt2Clear: true };
    }
    if (this.stagedDeferredGbuf !== null) {
      const stale = this.stagedDeferredGbuf.gbuf;
      this.stagedDeferredGbuf = null;
      const releaseStale = () => this.releaseDeferredGbufSet(stale);
      void this.lastCompletion.then(releaseStale, releaseStale);
    }
    const gbuf = this.allocateDeferredGbufSet(width, height, hasExtended);
    this.stagedDeferredGbuf = { width, height, hasExtended, gbuf };
    return { mrt: gbuf, needsRt2Clear: true };
  }
  markDeferredRt2ClearedByScheme2B(frameIndex: number): void {
    this.scheme2bClearedFrameIndex = frameIndex;
  }
  private obtainDummyDeferredRt3View(): GPUTextureView {
    if (this.dummyDeferredRt3View === null) {
      this.dummyDeferredRt3 = this.device.createTexture({
        label: "NativeSurface/dummy deferred RT3",
        size: [1, 1],
        format: OPAQUE_DEFERRED_RT3_FORMAT,
        usage:
          GPUTextureUsage.STORAGE_BINDING |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.RENDER_ATTACHMENT
      });
      this.dummyDeferredRt3View = createNativeTextureView(this.dummyDeferredRt3);
    }
    return this.dummyDeferredRt3View;
  }
  async preparePipelines(
    background: boolean,
    publication?: GpuNativeMaterialPublication,
    bendSss = false,
    sunShadows = true
  ): Promise<void> {
    const jobs: Promise<unknown>[] = [];
    if (background) {
      jobs.push(this.ready);
    }
    if (publication) {
      jobs.push(this.prepareDeferredPipelines(publication, bendSss, sunShadows));
    }
    await Promise.all(jobs);
  }
  private async prepareDeferredPipelines(
    publication: GpuNativeMaterialPublication,
    bendSss = false,
    sunShadows = true
  ): Promise<void> {
    const jobs: Promise<unknown>[] = [];
    for (const profile of publication.deferredLightingProfiles) {
      jobs.push(
        this.deferredLighting.prepare({
          ...profile,
          sunShadows: profile.physicalSun && sunShadows,
          bendSss: profile.physicalSun && bendSss
        })
      );
    }
    await Promise.all(jobs);
  }

  /**
   * Dev-only transactional hot-swap for OpaqueDeferredLightingPass.
   * Compiles and validates candidate pipelines against active profiles before
   * replacing the live owner; rolls back cleanly on error.
   */
  async hotSwapLightingPasses(overrides: {
    readonly DeferredCtor?: typeof OpaqueDeferredLightingPass;
    readonly bendSss?: boolean;
  }): Promise<{ readonly deferred: boolean }> {
    if (this.destroyed) {
      throw new Error("NativeSurface is destroyed");
    }
    const activeState = this.state ?? this.preparedState;
    const publication = activeState?.publication ?? null;
    const bendSss = overrides.bendSss === true;

    let nextDeferred: OpaqueDeferredLightingPass | null = null;

    this.device.pushErrorScope("validation");
    let compileError: unknown = null;
    try {
      const jobs: Promise<void>[] = [];
      if (overrides.DeferredCtor) {
        nextDeferred = new overrides.DeferredCtor(this.device);
        if (publication && publication.deferredLightingProfiles.length > 0) {
          for (const profile of publication.deferredLightingProfiles) {
            jobs.push(nextDeferred.prepare({ ...profile, bendSss: profile.physicalSun && bendSss }));
          }
        } else if (activeState?.deferredProfile) {
          jobs.push(nextDeferred.prepare({ ...activeState.deferredProfile, bendSss: activeState.deferredProfile.physicalSun && bendSss }));
        } else {
          jobs.push(
            nextDeferred.prepare({
              physicalSun: true,
              sunShadows: false,
              clouds: false,
              bendSss,
              globalIllumination: false,
              localLights: true,
              localShadows: false,
              localContactShadows: false,
              ambientOcclusion: "scalar",
              reflections: "off"
            })
          );
        }
      }
      await Promise.all(jobs);
    } catch (error) {
      compileError = error;
    }
    const validationErr = await this.device.popErrorScope();
    if (compileError !== null || validationErr !== null) {
      nextDeferred?.destroy();
      throw compileError ?? new Error(validationErr!.message);
    }

    const oldDeferred = nextDeferred ? this.deferredLighting : null;
    if (nextDeferred) {
      this.deferredLighting = nextDeferred;
    }
    this.bindGroups.clear();

    if (oldDeferred) {
      const retire = () => {
        oldDeferred.destroy();
      };
      void this.lastCompletion.then(retire, retire);
    }
    return {
      deferred: Boolean(nextDeferred)
    };
  }
  private neutralEntries: readonly GPUBindGroupEntry[] | null = null;
  private neutralEnvironmentEntries: readonly GPUBindGroupEntry[] | null = null;
  private neutralEnvironmentTexture: GPUTexture | null = null;
  private neutralGiTextures: readonly GPUTexture[] | null = null;
  private neutralGi: readonly GPUBindGroupEntry[] | null = null;
  private neutralSourceBuffers: readonly GPUBuffer[] | null = null;
  private neutralSurfaceWeatherBuffers: readonly GPUBuffer[] | null = null;
  private neutralSurfaceWeather: readonly GPUBindGroupEntry[] | null = null;
  private neutralCanopyVolumeBuffer: GPUBuffer | null = null;
  private neutralCanopyVolume: GPUBindGroupEntry | null = null;
  private neutralLocalContactTexture: GPUTexture | null = null;
  private neutralLocalContactEntry: GPUBindGroupEntry | null = null;
  private neutralGiOctTexture: GPUTexture | null = null;
  private neutralGiProbeGeomBuffer: GPUBuffer | null = null;
  private neutralGiOctEntries: readonly GPUBindGroupEntry[] | null = null;
  private ltcGgxLutBuffer: GPUBuffer | null = null;
  private ltcGgxLutEntry: GPUBindGroupEntry | null = null;
  private ltcGgxLutTexture: GPUTexture | null = null;
  private ltcGgxLutHardwareBindEntries: readonly GPUBindGroupEntry[] | null = null;
  private localVsmCompareEntry: GPUBindGroupEntry | null = null;
  private neutralBuffers: readonly GPUBuffer[] = [];
  private neutralTextures: readonly GPUTexture[] = [];
  private state: ExtentState | null = null;
  private readonly roleStates: ExtentState[] = [];
  private preparedState: ExtentState | null = null;
  private prepared = false;
  private preparing = false;
  private prepareEpoch = 0;
  private encoded = false;
  private destroyed = false;
  private lastCompletion: Promise<void> = Promise.resolve();
  private readonly retired = new Map<ExtentState, number>();
  // Attachment changes replace bind groups, not the ordered GPU scratch queue.
  // References include submitted retired states until their exact fences settle.
  private readonly accountingHandles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private readonly settingsData = new ArrayBuffer(NATIVE_SURFACE_SETTINGS_BYTES);
  private readonly settingsWords = new Uint32Array(this.settingsData);
  private readonly settingsFloats = new Float32Array(this.settingsData);
  private readonly shadingViewWords = new Uint32Array(4);
  private readonly routeMaxAlpha = new Float32Array(1);
  private readonly routeZeroOffset = new Uint32Array(2);

  constructor(
    private readonly device: GPUDevice,
    private readonly reactive = false,
    private readonly graphics?: GraphicsContext,
    /** Publish the HDR and Temporal seed/identity products used by reconstruction. */
    private readonly finalPixel = false,
    programs?: NativeSurface
  ) {
    if (finalPixel) {
      if (!reactive || device.limits.maxStorageTexturesPerShaderStage < 4) {
        throw new RangeError("Final Pixel requires HDR and all three Temporal products");
      }
    }
    this.tiles = new NativeExecutionTiles(device, finalPixel, graphics, programs?.tiles);
    this.deferredLighting = new OpaqueDeferredLightingPass(device);
    void device.lost.then(() => this.destroy());
  }

  get neutralLightingEntries(): readonly GPUBindGroupEntry[] {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralEntries !== null) {
      return this.neutralEntries;
    }
    const shadowConstants = this.device.createBuffer({
      label: "NativeSurface/disabled VSM constants",
      size: VSM_PROJECTION_CONSTANT_BYTES,
      usage: GPUBufferUsage.UNIFORM
    });
    const shadowVisibility = this.device.createTexture({
      label: "NativeSurface/disabled VSM atlas",
      size: [1, 1],
      format: "depth32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
    });
    const sampler = this.device.createSampler({ label: "NativeSurface/VSM point sampler" });
    this.neutralBuffers = [shadowConstants];
    this.neutralBuffers.forEach((buffer) => this.track(buffer, "buffer", buffer.size));
    this.track(shadowVisibility, "texture", 4);
    this.neutralTextures = [shadowVisibility];
    this.neutralEntries = [
      { binding: 8, resource: { buffer: shadowConstants } },
      { binding: 10, resource: createNativeTextureView(shadowVisibility) },
      { binding: 16, resource: sampler }
    ];
    return this.neutralEntries;
  }

  /** 1x1 D (a = 0, unsupported) and sky visibility for frames whose committed
   * programs consume GI while no GI producer runs (GI switched off at runtime). */
  get neutralGiEntries(): readonly GPUBindGroupEntry[] {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralGi !== null) {
      return this.neutralGi;
    }
    const diffuse = this.device.createTexture({
      label: "NativeSurface/neutral GI SH0",
      size: [1, 1],
      format: "rgba32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    const visibility = this.device.createTexture({
      label: "NativeSurface/neutral GI SH1",
      size: [1, 1],
      format: "rgba32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    const identity = this.device.createTexture({
      label: "NativeSurface/neutral GI meta",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.track(diffuse, "texture", 16);
    this.track(visibility, "texture", 16);
    this.track(identity, "texture", 8);
    this.neutralGiTextures = [diffuse, visibility, identity];
    this.neutralGi = [
      { binding: 17, resource: createNativeTextureView(diffuse) },
      { binding: 18, resource: createNativeTextureView(visibility) },
      { binding: 19, resource: createNativeTextureView(identity) }
    ];
    return this.neutralGi;
  }

  /** Dry-frame neutral W7 bindings (64 B zero uniform + 4 B zero occlusion storage buffer).
   * Shared by every lit opaque NativeSurface route so dry/wet/snow reuse 0 new PSO variants. */
  get neutralSurfaceWeatherEntries(): readonly GPUBindGroupEntry[] {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralSurfaceWeather !== null) {
      return this.neutralSurfaceWeather;
    }
    const uniformBuf = this.device.createBuffer({
      label: "NativeSurface/neutral surface weather uniform",
      size: SURFACE_WEATHER_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM
    });
    const occBuf = this.device.createBuffer({
      label: "NativeSurface/neutral surface weather occlusion",
      size: 4,
      usage: GPUBufferUsage.STORAGE
    });
    this.neutralSurfaceWeatherBuffers = [uniformBuf, occBuf];
    this.neutralSurfaceWeatherBuffers.forEach((buffer) => this.track(buffer, "buffer", buffer.size));
    this.neutralSurfaceWeather = [
      { binding: NATIVE_SURFACE_WEATHER_UNIFORM_BINDING, resource: { buffer: uniformBuf } },
      { binding: NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING, resource: { buffer: occBuf } }
    ];
    return this.neutralSurfaceWeather;
  }

  /** Neutral 16 B zero header for Group 1 @binding(25) 3D Volumetric Canopy AO buffer.
   * Exits on the first scalar `layer_count == 0u` branch on non-forest scenes (0.00 ms tax). */
  get neutralCanopyVolumeEntry(): GPUBindGroupEntry {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralCanopyVolume !== null) {
      return this.neutralCanopyVolume;
    }
    const canopyBuf = this.device.createBuffer({
      label: "NativeSurface/neutral canopy volume",
      size: CANOPY_VOLUME_HEADER_WORDS * 4,
      usage: GPUBufferUsage.STORAGE
    });
    this.neutralCanopyVolumeBuffer = canopyBuf;
    this.track(canopyBuf, "buffer", canopyBuf.size);
    this.neutralCanopyVolume = {
      binding: NATIVE_CANOPY_VOLUME_BINDING,
      resource: { buffer: canopyBuf }
    };
    return this.neutralCanopyVolume;
  }

  /** Neutral 1x1x1 white (1.0) 2d-array texture for Group 1 @binding(26) local BendSSS mask. */
  get neutralLocalContactShadowEntry(): GPUBindGroupEntry {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralLocalContactEntry !== null) {
      return this.neutralLocalContactEntry;
    }
    const format: GPUTextureFormat = this.device.features.has("texture-formats-tier1") ? "r8unorm" : "r32float";
    const tex = this.device.createTexture({
      label: "NativeSurface/neutral local contact shadows",
      size: [1, 1, 1],
      dimension: "2d",
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    if (format === "r8unorm") {
      this.device.queue.writeTexture({ texture: tex }, new Uint8Array([255]), { bytesPerRow: 256 }, [1, 1, 1]);
    } else {
      this.device.queue.writeTexture({ texture: tex }, new Float32Array([1.0]), { bytesPerRow: 256 }, [1, 1, 1]);
    }
    this.neutralLocalContactTexture = tex;
    this.track(tex, "texture", format === "r8unorm" ? 1 : 4);
    this.neutralLocalContactEntry = {
      binding: NATIVE_LOCAL_CONTACT_SHADOW_BINDING,
      resource: tex.createView({ dimension: "2d-array", baseArrayLayer: 0, arrayLayerCount: 1 })
    };
    return this.neutralLocalContactEntry;
  }

  /** Neutral 1x1 rgba16float + 32 B zero probe geometry for deferred Group 1 bindings 27/28. */
  get neutralGiOctSpecularEntries(): readonly GPUBindGroupEntry[] {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralGiOctEntries !== null) {
      return this.neutralGiOctEntries;
    }
    const octTex = this.device.createTexture({
      label: "NativeSurface/neutral GI oct filtered",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    const geomBuf = this.device.createBuffer({
      label: "NativeSurface/neutral GI probe geometry",
      size: GI_SCREEN_PROBE_GEOMETRY_BYTES,
      usage: GPUBufferUsage.STORAGE
    });
    this.track(octTex, "texture", 8);
    this.track(geomBuf, "buffer", geomBuf.size);
    this.neutralGiOctTexture = octTex;
    this.neutralGiProbeGeomBuffer = geomBuf;
    this.neutralGiOctEntries = [
      { binding: NATIVE_GI_OCT_BINDING, resource: createNativeTextureView(octTex) },
      { binding: NATIVE_GI_PROBE_GEOM_BINDING, resource: { buffer: geomBuf } }
    ];
    return this.neutralGiOctEntries;
  }

  /** Immutable 16 KiB pre-inverted `rgba16float` LTC GGX uniform LUT for fused/forward 16-texture-capped paths (binding 29). */
  get ltcGgxLutBindingEntry(): GPUBindGroupEntry {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate LTC LUT after teardown");
    }
    if (this.ltcGgxLutEntry !== null) {
      return this.ltcGgxLutEntry;
    }
    const lutBuf = this.device.createBuffer({
      label: "NativeSurface/LTC GGX LUT uniform",
      size: LTC_GGX_LUT_BYTES,
      usage: GPUBufferUsage.UNIFORM,
      mappedAtCreation: true
    });
    new Uint16Array(lutBuf.getMappedRange()).set(createLtcGgxLutData());
    lutBuf.unmap();
    this.track(lutBuf, "buffer", lutBuf.size);
    this.ltcGgxLutBuffer = lutBuf;
    this.ltcGgxLutEntry = { binding: NATIVE_LTC_LUT_BINDING, resource: { buffer: lutBuf } };
    return this.ltcGgxLutEntry;
  }

  /** Immutable 16 KiB hardware-filtered `rgba16float` 2D-array LTC GGX LUT + linear clamp sampler (bindings 29 & 30). */
  get ltcGgxLutHardwareEntries(): readonly GPUBindGroupEntry[] {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate hardware LTC LUT after teardown");
    }
    if (this.ltcGgxLutHardwareBindEntries !== null) {
      return this.ltcGgxLutHardwareBindEntries;
    }
    const lutTex = this.device.createTexture({
      label: "NativeSurface/LTC GGX LUT 2d-array",
      size: [LTC_GGX_TEX_DIM, LTC_GGX_TEX_DIM, LTC_GGX_TEX_LAYERS],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    this.device.queue.writeTexture(
      { texture: lutTex },
      createLtcGgxLutData(),
      { bytesPerRow: LTC_GGX_TEX_DIM * 8, rowsPerImage: LTC_GGX_TEX_DIM },
      [LTC_GGX_TEX_DIM, LTC_GGX_TEX_DIM, LTC_GGX_TEX_LAYERS]
    );
    const sampler = this.device.createSampler({
      label: "NativeSurface/LTC GGX LUT sampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.track(lutTex, "texture", LTC_GGX_LUT_BYTES);
    this.ltcGgxLutTexture = lutTex;
    this.ltcGgxLutHardwareBindEntries = [
      {
        binding: NATIVE_LTC_LUT_BINDING,
        resource: lutTex.createView({
          dimension: "2d-array",
          baseArrayLayer: 0,
          arrayLayerCount: LTC_GGX_TEX_LAYERS
        })
      },
      { binding: NATIVE_LTC_LUT_SAMPLER_BINDING, resource: sampler }
    ];
    return this.ltcGgxLutHardwareBindEntries;
  }

  /** Hardware Reverse-Z `greater-equal` linear comparison sampler for Local VSM PCF/PCSS (binding 31). */
  get localVsmCompareSamplerEntry(): GPUBindGroupEntry {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate Local VSM compare sampler after teardown");
    }
    if (this.localVsmCompareEntry !== null) {
      return this.localVsmCompareEntry;
    }
    const sampler = this.device.createSampler({
      label: "NativeSurface/Local VSM compare sampler",
      minFilter: "linear",
      magFilter: "linear",
      compare: "greater-equal",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.localVsmCompareEntry = { binding: NATIVE_LOCAL_VSM_SAMPLER_BINDING, resource: sampler };
    return this.localVsmCompareEntry;
  }

  /** Absent environment radiance contributes exactly zero to every IBL lobe.
   * The same zero texel supplies diffuse/specular/DFG; no convolution is needed. */
  get absentEnvironmentSpecular(): GPUTexture {
    void this.absentEnvironmentEntries;
    return this.neutralEnvironmentTexture!;
  }
  get absentEnvironmentEntries(): readonly GPUBindGroupEntry[] {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralEnvironmentEntries !== null) {
      return this.neutralEnvironmentEntries;
    }
    const texture = this.device.createTexture({
      label: "NativeSurface/absent environment radiance",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.neutralEnvironmentTexture = texture;
    this.track(texture, "texture", 8);
    const view = createNativeTextureView(texture);
    const sampler = this.device.createSampler({
      label: "NativeSurface/absent environment sampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.neutralEnvironmentEntries = [
      { binding: 5, resource: view },
      { binding: 6, resource: view },
      { binding: 7, resource: view },
      { binding: 15, resource: sampler }
    ];
    return this.neutralEnvironmentEntries;
  }

  get hdr(): GPUTexture {
    if (!this.prepared || this.preparedState === null) {
      throw new Error("NativeSurface has no prepared HDR product");
    }
    return this.preparedState.hdr;
  }

  /** Readonly view of the most recent prepared surface textures for cold diagnostic readbacks. */
  get lastProducts(): Readonly<{
    hdr: GPUTexture;
    visibility: GPUTexture;
    depth: GPUTexture;
    width: number;
    height: number;
  }> | null {
    const current = this.state ?? this.preparedState;
    if (current === null) {
      return null;
    }
    return {
      hdr: current.hdr,
      visibility: current.visibility,
      depth: current.depth,
      width: current.width,
      height: current.height
    };
  }

  get executionBins(): NativeExecutionBins {
    if (!this.prepared || this.preparedState === null) {
      throw new Error("NativeSurface has no prepared execution bins");
    }
    return this.preparedState.bins;
  }

  get allocatedBytes(): number {
    const allocations = new Set<ExtentAllocation>();
    if (this.state !== null) {
      allocations.add(this.state.allocation);
    }
    if (this.preparedState !== null) {
      allocations.add(this.preparedState.allocation);
    }
    for (const state of this.retired.keys()) {
      allocations.add(state.allocation);
    }
    let total =
      this.neutralBuffers.reduce((total, buffer) => total + buffer.size, 0) +
      (this.neutralSourceBuffers?.reduce((sum, buffer) => sum + buffer.size, 0) ?? 0) +
      (this.neutralSurfaceWeatherBuffers?.reduce((sum, buffer) => sum + buffer.size, 0) ?? 0) +
      (this.neutralCanopyVolumeBuffer?.size ?? 0) +
      (this.neutralEntries === null ? 0 : 4) +
      (this.neutralEnvironmentTexture === null ? 0 : 8) +
      (this.neutralGiTextures === null ? 0 : 40);
    for (const allocation of allocations) {
      total += allocation.width * allocation.height * Number(allocation.ownedHdr !== null) * 8;
      total += allocation.deferredGbuf
        ? allocation.width *
          allocation.height *
          (OPAQUE_DEFERRED_FAST_STRIDE_BYTES +
            (allocation.deferredGbuf.rt3 !== null ? OPAQUE_DEFERRED_EXT_STRIDE_BYTES : 0))
        : 0;
      total += allocation.deferredLocalDirect ? allocation.width * allocation.height * OPAQUE_DEFERRED_LOCAL_DIRECT_BYTES : 0;
      total += allocation.resources.reduce((bytes, buffer) => bytes + buffer.size, 0);
    }
    if (this.stagedDeferredGbuf !== null) {
      total +=
        this.stagedDeferredGbuf.width *
        this.stagedDeferredGbuf.height *
        (OPAQUE_DEFERRED_FAST_STRIDE_BYTES +
          (this.stagedDeferredGbuf.hasExtended ? OPAQUE_DEFERRED_EXT_STRIDE_BYTES : 0));
    }
    return total + this.tiles.allocatedBytes;
  }

  canPrepareFrame(): boolean {
    return !this.destroyed && !this.prepared && !this.preparing;
  }

  private sourceBindings(frame: NativeSurfaceFrame): NativeSurfaceFrame {
    // Final-Pixel Unlit still publishes a requested emissive source. An
    // Unlit-only scene has no lighting owner; bind a disabled source range.
    // Other lighting entries (e.g. neutral GI views) may still be present, so
    // test for the source directory itself rather than an empty list.
    const hasSource = (binding: number) => frame.lightingEntries.some((entry) => entry.binding === binding);
    if (this.finalPixel && !hasSource(2) && !hasSource(9)) {
      if (this.neutralSourceBuffers === null) {
        this.neutralSourceBuffers = [
          this.device.createBuffer({
            label: "NativeSurface/disabled source directory",
            size: 4,
            usage: GPUBufferUsage.STORAGE
          }),
          this.device.createBuffer({
            label: "NativeSurface/disabled source ranges",
            size: FINAL_PIXEL_LIGHTING_RANGES_BYTES,
            usage: GPUBufferUsage.UNIFORM
          })
        ];
        this.neutralSourceBuffers.forEach((buffer) => this.track(buffer, "buffer", buffer.size));
      }
      frame = {
        ...frame,
        lightingEntries: [
          ...frame.lightingEntries,
          { binding: 2, resource: { buffer: this.neutralSourceBuffers[0]! } },
          { binding: 9, resource: { buffer: this.neutralSourceBuffers[1]! } }
        ]
      };
    }
    const missingWeather = !hasSource(NATIVE_SURFACE_WEATHER_UNIFORM_BINDING) || !hasSource(NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING);
    if (missingWeather) {
      const defaults = this.neutralSurfaceWeatherEntries;
      const additions = defaults.filter(
        (entry) => !frame.lightingEntries.some((existing) => existing.binding === entry.binding)
      );
      if (additions.length > 0) {
        frame = {
          ...frame,
          lightingEntries: [...frame.lightingEntries, ...additions]
        };
      }
    }
    if (!hasSource(NATIVE_CANOPY_VOLUME_BINDING)) {
      frame = {
        ...frame,
        lightingEntries: [...frame.lightingEntries, this.neutralCanopyVolumeEntry]
      };
    }
    if (!hasSource(NATIVE_LOCAL_CONTACT_SHADOW_BINDING)) {
      frame = {
        ...frame,
        lightingEntries: [...frame.lightingEntries, this.neutralLocalContactShadowEntry]
      };
    }
    if (!hasSource(NATIVE_GI_OCT_BINDING) || !hasSource(NATIVE_GI_PROBE_GEOM_BINDING)) {
      const additions = this.neutralGiOctSpecularEntries.filter(
        (entry) => !frame.lightingEntries.some((existing) => existing.binding === entry.binding)
      );
      if (additions.length > 0) {
        frame = {
          ...frame,
          lightingEntries: [...frame.lightingEntries, ...additions]
        };
      }
    }
    if (!hasSource(NATIVE_LTC_LUT_BINDING)) {
      frame = {
        ...frame,
        lightingEntries: [...frame.lightingEntries, this.ltcGgxLutBindingEntry]
      };
    }
    if (!hasSource(NATIVE_LOCAL_VSM_SAMPLER_BINDING)) {
      frame = {
        ...frame,
        lightingEntries: [...frame.lightingEntries, this.localVsmCompareSamplerEntry]
      };
    }
    return frame;
  }

  async prepareFrame(frame: NativeSurfaceFrame): Promise<void> {
    if (this.destroyed || this.prepared || this.preparing) {
      throw new Error("NativeSurface is stopped or already prepared");
    }
    frame = this.sourceBindings(frame);
    this.validate(frame);
    this.preparing = true;
    const epoch = ++this.prepareEpoch;
    try {
      await this.ready;
      await frame.publication.ready;
      await this.prepareDeferredPipelines(frame.publication, frame.bendSssMask !== undefined, frame.hasActiveSunShadows ?? true);
      await this.tiles.prepare(this.executionFrame(frame));
      if (this.destroyed || epoch !== this.prepareEpoch) {
        throw new Error("NativeSurface prepare was superseded");
      }
      this.preparing = false;
      this.prepareFrameNow(frame);
    } finally {
      this.preparing = false;
      if (!this.prepared) {
        this.tiles.abort();
      }
    }
  }

  private executionFrame(frame: NativeSurfaceFrame): NativeExecutionTileFrame {
    return {
      width: frame.width,
      height: frame.height,
      publication: frame.publication,
      visibility: frame.visibility,
      completion: frame.geometry.completion,
      instances: frame.geometry.instances,
      generation: frame.generation,
      generationSource: frame.generationSource,
      microDispatch: frame.microDispatch
    };
  }

  /** Production has already admitted all PSOs; late-bound graph products need no await. */
  prepareFrameNow(frame: NativeSurfaceFrame): void {
    if (this.destroyed || this.prepared || this.preparing) {
      throw new Error("NativeSurface is stopped or already prepared");
    }
    frame = this.sourceBindings(frame);
    this.validate(frame);
    if (!this.tiles.prepared) {
      this.tiles.prepareNow(this.executionFrame(frame));
    }
    // Synchronous preparation consumes descriptors and uploads numeric values
    // before returning. No CPU descriptor is retained by a GPU consumer.
    this.preparing = true;
    const epoch = ++this.prepareEpoch;
    let candidate: ExtentState | null = null;
    try {
      if (this.destroyed || epoch !== this.prepareEpoch) {
        throw new Error("NativeSurface prepare was superseded");
      }
      const resourceIdentity = (entries: readonly GPUBindGroupEntry[]): unknown[] =>
        entries.flatMap((entry) => {
          const resource = entry.resource as GPUBufferBinding;
          return resource.buffer === undefined
            ? [entry.binding, entry.resource]
            : [entry.binding, resource.buffer, resource.offset ?? 0, resource.size ?? resource.buffer.size];
        });
      const identity: unknown[] = [
        frame.width,
        frame.height,
        frame.output,
        frame.reflections?.receivers,
        frame.publication,
        frame.visibility,
        frame.depth,
        frame.background,
        frame.reactive,
        frame.preExposure,
        frame.camera,
        frame.generationSource,
        ...Object.values(frame.geometry).flat(),
        ...resourceIdentity(frame.lightingEntries),
        ...frame.routes.flatMap((route) => [
          route.programIndex,
          route.bindingSet,
          route.unlit,
          ...resourceIdentity(route.materialEntries)
        ])
      ];
      if (
        this.state === null ||
        this.state.identity.length !== identity.length ||
        this.state.identity.some((value, index) => value !== identity[index])
      ) {
        const cached = this.roleStates.find(
          (state) =>
            state.allocation === this.state?.allocation &&
            state.identity.length === identity.length &&
            state.identity.every((value, index) => value === identity[index])
        );
        if (cached) {
          cached.allocation.references++;
          candidate = cached;
        } else {
          this.validateProfiles(frame);
          candidate = this.createState(frame, identity);
        }
        if (this.destroyed || epoch !== this.prepareEpoch) {
          throw new Error("NativeSurface stopped during prepare");
        }
      }
      const state = candidate ?? this.state!;
      for (const route of state.routes) {
        if (route.feedback) {
          if (!frame.virtualFeedback) {
            throw new Error("VT Surface requires a live feedback binding");
          }
          (route.groups as GPUBindGroup[])[2] = this.bindGroups.create(this.device, {
            layout: route.feedback.layout,
            entries: [...route.feedback.entries, { binding: 1, resource: { buffer: frame.virtualFeedback } }]
          });
        }
      }
      const words = this.settingsWords;
      const floats = this.settingsFloats;
      words.fill(0, 0, 8);
      words[2] = Number(
        frame.background === undefined &&
          state.bins.queue === null &&
          state.routes.length > 0 &&
          state.deferredGbuf === undefined
      );
      words[3] = Number(frame.temporalActive ?? false);
      this.currentReflectionMaxAlpha = frame.reflections?.maxAlpha ?? 0;
      this.currentHasActiveSunShadows = frame.hasActiveSunShadows ?? true;
      this.currentDepthPyramid = frame.depthPyramid;
      this.currentBendSssMask = frame.bendSssMask;
      this.currentHasActiveLocalLightWork = frame.hasActiveLocalLightWork ?? true;
      this.currentHasActiveLocalShadows = frame.hasActiveLocalShadows ?? true;
      this.currentHasActiveLocalContactShadows = frame.hasActiveLocalContactShadows ?? true;
      this.currentHasActivePunctualLights = frame.hasActivePunctualLights ?? true;
      this.currentHasActiveRectAreaLights = frame.hasActiveRectAreaLights ?? true;
      this.currentMicroDispatch = frame.microDispatch;
      floats[0] = frame.mipBias ?? 0;
      words[NATIVE_SURFACE_DEBUG_WORDS.borders] = Number(frame.diagnostic?.borders ?? false) | (Number(frame.giWorldCandidate === true) << 1);
      floats[5] = frame.giContactOcclusion ?? 0;
      words[NATIVE_SURFACE_DEBUG_WORDS.mode] = frame.diagnostic?.mode ?? 0;
      words[NATIVE_SURFACE_DEBUG_WORDS.source] = frame.diagnostic?.source ?? 0xffffffff;
      words[8] = frame.width;
      words[9] = frame.height;
      words[10] = frame.frameIndex;
      words[11] = frame.generation;
      floats[12] = frame.cameraPosition[0];
      floats[13] = frame.cameraPosition[1];
      floats[14] = frame.cameraPosition[2];
      floats[15] = 1;
      for (let index = 0; index < 16; index++) {
        floats[16 + index] = frame.viewMatrix[index]!;
      }
      this.device.queue.writeBuffer(state.settings, 0, this.settingsData);
      const diagnosticCode = PHYSICAL_LIGHTING_DIAGNOSTICS[frame.lightingDiagnostic ?? "all"];
      this.shadingViewWords[0] = frame.width;
      this.shadingViewWords[1] = frame.height;
      this.shadingViewWords[2] = frame.frameIndex;
      this.shadingViewWords[3] = diagnosticCode;
      this.currentFrameIndex = frame.frameIndex;
      this.device.queue.writeBuffer(state.shadingView, 0, this.shadingViewWords);
      state.routes.forEach((route, index) => {
        if (frame.reflections) {
          this.routeMaxAlpha[0] = frame.reflections.maxAlpha;
          this.device.queue.writeBuffer(route.constants, 12, this.routeMaxAlpha);
        }
        this.device.queue.writeBuffer(route.constants, 4, this.routeZeroOffset);
        const values = frame.routes[index]!.frameInputs;
        this.device.queue.writeBuffer(route.inputs, 0, values);
      });
      // Preparation owns a candidate. Only the submitted frame can replace the
      // active extent; abort/retry must leave the previous extent usable.
      this.preparedState = state;
      candidate = null;
      this.prepared = true;
      this.encoded = false;
      this.gbufferEncoded = false;
    } catch (error) {
      if (candidate !== null) {
        this.release(candidate);
      }
      throw error;
    } finally {
      this.preparing = false;
    }
  }

  private validate(frame: NativeSurfaceFrame): void {
    if (frame.output !== undefined) {
      const required =
        GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT;
      if (
        frame.output.width !== frame.width ||
        frame.output.height !== frame.height ||
        frame.output.depthOrArrayLayers !== 1 ||
        frame.output.format !== "rgba16float" ||
        (frame.output.usage & required) !== required ||
        frame.output === frame.background
      ) {
        throw new RangeError(
          "NativeSurface HDR output requires the complete initialization/write profile and a distinct source"
        );
      }
    }
    if (this.reactive !== (frame.reactive !== undefined)) {
      throw new Error("NativeSurface demanded reactive profile must match its physical outputs");
    }
    for (const dimension of [frame.width, frame.height]) {
      if (
        !Number.isSafeInteger(dimension) ||
        dimension < 1 ||
        dimension > this.device.limits.maxTextureDimension2D
      ) {
        throw new RangeError("NativeSurface extent exceeds negotiated limits");
      }
      if (Math.ceil(dimension / 8) > this.device.limits.maxComputeWorkgroupsPerDimension) {
        throw new RangeError("NativeSurface extent exceeds the background/dense dispatch limit");
      }
    }
    if (
      !Number.isSafeInteger(frame.generation) ||
      frame.generation < 1 ||
      frame.generation > 0xffffffff ||
      !Number.isSafeInteger(frame.frameIndex) ||
      frame.frameIndex < 0 ||
      frame.frameIndex > 0xffffffff
    ) {
      throw new RangeError("NativeSurface frame context must be complete u32 values");
    }
    if (
      frame.preExposure.size < 4 ||
      frame.camera.size < PACKED_CAMERA_TYPE.size ||
      (frame.camera.usage & GPUBufferUsage.COPY_SRC) === 0 ||
      (frame.preExposure.usage & GPUBufferUsage.COPY_SRC) === 0 ||
      frame.viewMatrix.length !== 16 ||
      ![...frame.cameraPosition, ...Array.from(frame.viewMatrix)].every((value) =>
        Number.isFinite(Math.fround(value))
      )
    ) {
      throw new RangeError("NativeSurface requires finite camera and a GPU pre-exposure product");
    }
    for (const image of [
      frame.visibility,
      frame.depth,
      ...(frame.background ? [frame.background] : []),
      ...(frame.reactive ? [frame.reactive] : [])
    ]) {
      if (image.width !== frame.width || image.height !== frame.height || image.depthOrArrayLayers !== 1) {
        throw new RangeError("Native Surface input products must share the render extent");
      }
    }
    if (
      frame.visibility.format !== "rg32uint" ||
      frame.depth.format !== "depth32float" ||
      (frame.background && frame.background.format !== "rgba16float") ||
      (frame.reactive && frame.reactive.format !== "rgba8unorm")
    ) {
      throw new RangeError("Native Surface winner/Aux formats violate their consumer contract");
    }
    for (const image of [frame.visibility, frame.depth]) {
      if ((image.usage & GPUTextureUsage.TEXTURE_BINDING) === 0) {
        throw new RangeError("NativeSurface sampled input products require TEXTURE_BINDING usage");
      }
    }
    if (frame.background && (frame.background.usage & GPUTextureUsage.COPY_SRC) === 0) {
      throw new RangeError("NativeSurface background initialization image requires COPY_SRC usage");
    }
    if (
      frame.reactive !== undefined &&
      (frame.reactive.usage & (GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT)) !==
        (GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT)
    ) {
      throw new RangeError(
        "NativeSurface reactive product requires STORAGE_BINDING and RENDER_ATTACHMENT usage"
      );
    }
    const geometry = frame.geometry;
    if (geometry.banks.length < 1 || geometry.banks.length > 4) {
      throw new Error("Virtual Geometry requires 1 to 4 resident geometry banks");
    }
    for (const buffer of [
      geometry.completion,
      geometry.residentClusters,
      geometry.instances,
      ...(geometry.sourceInstances ? [geometry.sourceInstances] : []),
      frame.publication.data,
      ...geometry.banks
    ]) {
      if (
        buffer.size < 4 ||
        buffer.size > Number(this.device.limits.maxStorageBufferBindingSize) ||
        (buffer.usage & GPUBufferUsage.STORAGE) === 0
      ) {
        throw new RangeError("NativeSurface borrowed GPU data requires STORAGE usage");
      }
    }
    const bins = frame.publication.bins;
    if (
      bins.length !== frame.routes.length ||
      bins.some(
        (bin, index) =>
          bin.programIndex !== frame.routes[index]!.programIndex ||
          bin.bindingSet !== frame.routes[index]!.bindingSet
      )
    ) {
      throw new Error("NativeSurface routes must cover the complete publication bins in order");
    }
    for (const route of frame.routes) {
      if (!route.frameInputs.every(Number.isFinite)) {
        throw new RangeError("Native frame inputs must contain finite values");
      }
    }
  }

  /** Verify the compiled physical profile before allocating an extent candidate. */
  private validateProfiles(frame: NativeSurfaceFrame): void {
    if (
      frame.reflections &&
      (!Number.isFinite(frame.reflections.maxAlpha) ||
        frame.reflections.maxAlpha <= 0 ||
        frame.reflections.maxAlpha > 1 ||
        frame.reflections.receivers.size <
          frame.width * frame.height * sssrReceiverStride(frame.reflections.lobeCount) ||
        frame.width * frame.height * sssrReceiverStride(frame.reflections.lobeCount) >
          this.device.limits.maxStorageBufferBindingSize ||
        (frame.reflections.receivers.usage & (GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)) !==
          (GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST))
    ) {
      throw new RangeError("Native reflection receiver requires the complete writable viewport");
    }
    const compact = frame.publication.bins.length > 1;
    const settingsBytes = NATIVE_SURFACE_SETTINGS_BYTES;
    if (
      settingsBytes > this.device.limits.maxUniformBufferBindingSize ||
      settingsBytes > Number(this.device.limits.maxBufferSize)
    ) {
      throw new RangeError("NativeSurface frame settings exceed negotiated uniform limits");
    }
    for (const route of frame.routes) {
      const descriptor = frame.publication.descriptor(route.programIndex);
      if (
        descriptor.groups.length !== 4 ||
        descriptor.workgroupSize !== 64 ||
        descriptor.entryPoint !== "main"
      ) {
        throw new Error("NativeSurface requires its complete four-group native shader profile");
      }
      const isDeferred = descriptor.deferredLighting !== undefined;
      const geometry = descriptor.groups[0]!;
      const lighting = descriptor.groups[1]!;
      const material = descriptor.groups[2]!;
      const bankBindings = Array.from({ length: frame.geometry.banks.length }, (_, i) => 11 + i);
      const usesColdInstances = geometry.some((entry) => entry.binding === 16);
      if (usesColdInstances && frame.geometry.sourceInstances === undefined) {
        throw new Error("NativeSurface route requiring cold source instances must provide sourceInstances");
      }
      const geometryBindings = [
        0,
        1,
        2,
        4,
        5,
        ...(isDeferred
          ? [
              OPAQUE_DEFERRED_RT0_BINDING,
              OPAQUE_DEFERRED_RT1_BINDING,
              OPAQUE_DEFERRED_RT2_BINDING,
              OPAQUE_DEFERRED_RT3_BINDING
            ]
          : [7]),
        ...(this.reactive && !isDeferred ? [8] : []),
        ...bankBindings,
        ...(!isDeferred && frame.reflections ? [15] : []),
        ...(usesColdInstances ? [16] : [])
      ];
      const usesVt = frame.publication.entries.some(
        (entry) => entry.programIndex === route.programIndex && entry.program.virtualTextures
      );
      const usesWind = material.some(
        (entry) => entry.binding === 5 || entry.binding === 6 || entry.binding === 7
      );
      const materialBindings = [
        0,
        3,
        4,
        ...(usesVt ? [1] : []),
        ...(compact ? [2] : []),
        ...(usesWind ? [5, 6, 7] : [])
      ];
      if (
        geometry.length !== geometryBindings.length ||
        geometryBindings.some((binding) => !geometry.some((entry) => entry.binding === binding)) ||
        material.length !== materialBindings.length ||
        materialBindings.some((binding) => !material.some((entry) => entry.binding === binding))
      ) {
        throw new Error(
          "NativeSurface dense/compact, reactive or Product shader profile is incompatible with its resources"
        );
      }
      if (lighting.every((entry) => entry.binding === 2 || entry.binding === 9) !== route.unlit) {
        throw new Error("NativeSurface Unlit route must match the compiled lighting profile");
      }
      for (const [group, bindings, type] of [
        [geometry, [0], "uniform"],
        [geometry, [1, 2, 4, ...bankBindings, ...(usesColdInstances ? [16] : [])], "read-only-storage"],
        [geometry, !isDeferred && frame.reflections ? [15] : [], "storage"],
        [material, [0, ...(compact ? [2] : [])], "read-only-storage"],
        [material, usesVt ? [1] : [], "storage"],
        [material, [3, 4, ...(usesWind ? [5] : [])], "uniform"]
      ] as const) {
        for (const binding of bindings) {
          if (group.find((entry) => entry.binding === binding)?.buffer?.type !== type) {
            throw new Error("NativeSurface native buffer access does not match its binding ABI");
          }
        }
      }
      if (
        usesWind &&
        (material.find((entry) => entry.binding === 6)?.texture?.sampleType !== "float" ||
          material.find((entry) => entry.binding === 7)?.sampler?.type !== "filtering")
      ) {
        throw new Error("NativeSurface wind bindings do not match GlobalWindField ABI");
      }
      if (usesWind && (frame.wind ?? this.graphics?.globalWind.bindings) === undefined) {
        throw new Error("Wind-animated NativeSurface route requires GlobalWindField bindings");
      }
      if (
        geometry.find((entry) => entry.binding === 5)?.texture?.sampleType !== "uint" ||
        (!isDeferred && geometry.find((entry) => entry.binding === 7)?.storageTexture?.format !== "rgba16float") ||
        (isDeferred &&
          (geometry.find((entry) => entry.binding === OPAQUE_DEFERRED_RT0_BINDING)?.storageTexture?.format !==
            OPAQUE_DEFERRED_RT0_FORMAT ||
            geometry.find((entry) => entry.binding === OPAQUE_DEFERRED_RT1_BINDING)?.storageTexture?.format !==
              OPAQUE_DEFERRED_RT1_FORMAT ||
            geometry.find((entry) => entry.binding === OPAQUE_DEFERRED_RT2_BINDING)?.storageTexture?.format !==
              OPAQUE_DEFERRED_RT2_FORMAT ||
            geometry.find((entry) => entry.binding === OPAQUE_DEFERRED_RT3_BINDING)?.storageTexture?.format !==
              OPAQUE_DEFERRED_RT3_FORMAT)) ||
        (this.reactive &&
          !isDeferred &&
          geometry.find((entry) => entry.binding === 8)?.storageTexture?.format !== "rgba8unorm")
      ) {
        throw new Error("NativeSurface native image bindings do not match winner/HDR/reactive formats");
      }
      let storageBuffers = 0;
      let uniforms = 0;
      let sampled = 0;
      let storageTextures = 0;
      let samplers = 0;
      for (const group of descriptor.groups) {
        if (group.length > this.device.limits.maxBindingsPerBindGroup) {
          throw new RangeError("NativeSurface binding group exceeds negotiated limits");
        }
        for (const entry of group) {
          if (entry.buffer !== undefined) {
            if (entry.buffer.type === "uniform") {
              uniforms++;
            } else {
              storageBuffers++;
            }
          }
          if (entry.texture !== undefined) {
            sampled++;
          }
          if (entry.storageTexture !== undefined) {
            storageTextures++;
          }
          if (entry.sampler !== undefined) {
            samplers++;
          }
        }
      }
      if (
        descriptor.groups.length > this.device.limits.maxBindGroups ||
        storageBuffers > this.device.limits.maxStorageBuffersPerShaderStage ||
        uniforms > this.device.limits.maxUniformBuffersPerShaderStage ||
        sampled > this.device.limits.maxSampledTexturesPerShaderStage ||
        storageTextures > this.device.limits.maxStorageTexturesPerShaderStage ||
        samplers > this.device.limits.maxSamplersPerShaderStage
      ) {
        throw new RangeError("NativeSurface complete shader resources exceed negotiated limits");
      }
      const program = frame.publication.entries.find(
        (entry) => entry.programIndex === route.programIndex
      )!.program;
      const inputBytes = Math.max(16, program.inputCount * 16);
      let requiredInputs = 0;
      program.inputs.forEach((input, index) => {
        if (input.domain === "dynamic" || input.domain === "nonlocal") {
          requiredInputs = (index + 1) * 16;
        }
      });
      if (
        route.frameInputs.byteLength % 16 !== 0 ||
        route.frameInputs.byteLength < requiredInputs ||
        route.frameInputs.byteLength > inputBytes ||
        inputBytes > this.device.limits.maxUniformBufferBindingSize ||
        inputBytes > Number(this.device.limits.maxBufferSize)
      ) {
        throw new RangeError("NativeSurface frame inputs must cover the compiled dynamic input profile");
      }
      this.validateEntries(
        lighting.filter((entry) => entry.binding !== 4),
        frame.lightingEntries.filter(
          (entry) => entry.binding !== 4 && lighting.some((expected) => expected.binding === entry.binding)
        )
      );
      this.validateEntries(descriptor.groups[3]!, route.materialEntries);
    }
  }

  private validateEntries(
    layout: readonly GPUBindGroupLayoutEntry[],
    entries: readonly GPUBindGroupEntry[]
  ): void {
    if (
      entries.length !== layout.length ||
      new Set(entries.map((entry) => entry.binding)).size !== entries.length
    ) {
      throw new Error(
        `NativeSurface binding resources must exactly cover their compiled profile: layout [${layout
          .map((entry) => entry.binding)
          .join(",")}] vs resources [${entries.map((entry) => entry.binding).join(",")}]`
      );
    }
    for (const expected of layout) {
      const actual = entries.find((entry) => entry.binding === expected.binding);
      if (actual === undefined) {
        throw new Error("NativeSurface binding resources omit a compiled input");
      }
      if (expected.buffer !== undefined) {
        const resource = actual.resource as GPUBufferBinding;
        const uniform = expected.buffer.type === "uniform";
        const usage = uniform ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE;
        const offset = resource.offset ?? 0;
        const size = resource.size ?? (resource.buffer?.size ?? 0) - offset;
        const alignment = uniform
          ? this.device.limits.minUniformBufferOffsetAlignment
          : this.device.limits.minStorageBufferOffsetAlignment;
        const limit = uniform
          ? this.device.limits.maxUniformBufferBindingSize
          : this.device.limits.maxStorageBufferBindingSize;
        if (
          resource.buffer === undefined ||
          (resource.buffer.usage & usage) === 0 ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          offset % alignment !== 0 ||
          !Number.isSafeInteger(size) ||
          size < Math.max(4, expected.buffer.minBindingSize ?? 0) ||
          size % 4 !== 0 ||
          size > Number(limit) ||
          offset + size > resource.buffer.size
        ) {
          throw new RangeError(
            "NativeSurface borrowed buffer binding violates its size, access or alignment profile"
          );
        }
      }
    }
  }

  private reusableAllocation(frame: NativeSurfaceFrame): ExtentAllocation | null {
    const allocation = this.state?.allocation;
    const deferredProfile = frame.routes
      .map((route) => frame.publication.descriptor(route.programIndex).deferredLighting)
      .find((profile) => profile !== undefined);
    const needDeferred = deferredProfile !== undefined;
    const needDeferredExt = needDeferred && frame.hasDeferredExtended !== false;
    const needLocalDirect = deferredProfile?.localLights === true;
    if (
      allocation !== undefined &&
      allocation.width === frame.width &&
      allocation.height === frame.height &&
      allocation.bins.plan.windowTiles[0] === Math.ceil(frame.width / 8) &&
      allocation.bins.plan.windowTiles[1] === Math.ceil(frame.height / 8) &&
      allocation.publication === frame.publication &&
      allocation.borrowedOutput === (frame.output !== undefined) &&
      (allocation.deferredGbuf !== undefined) === needDeferred &&
      (allocation.deferredGbuf !== undefined ? allocation.deferredGbuf.rt3 !== null : false) === needDeferredExt &&
      (allocation.deferredLocalDirect !== undefined) === needLocalDirect
    ) {
      return allocation;
    }
    return null;
  }

  private createState(frame: NativeSurfaceFrame, identity: readonly unknown[]): ExtentState {
    const previous = this.reusableAllocation(frame);
    const bins = this.tiles.bins;
    const resources: GPUBuffer[] = previous?.resources ?? [];
    let allocation: ExtentAllocation | null = previous;
    let hdr: GPUTexture | null = null;
    let deferredGbuf: DeferredGbufSet | undefined;
    let deferredLocalDirect: GPUTexture | undefined;
    const buffer = (size: number, values?: Uint32Array): GPUBuffer => {
      const result = this.device.createBuffer({
        label: "NativeSurface/frame uniforms",
        size,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
        mappedAtCreation: values !== undefined
      });
      resources.push(result);
      this.track(result, "buffer", size);
      if (values !== undefined) {
        new Uint32Array(result.getMappedRange()).set(values);
        result.unmap();
      }
      return result;
    };
    try {
      const settings =
        previous?.settings ??
        buffer(NATIVE_SURFACE_SETTINGS_BYTES);
      const shadingView = previous?.shadingView ?? buffer(16);
      const deferredProfile = frame.routes
        .map((route) => frame.publication.descriptor(route.programIndex).deferredLighting)
        .find((profile) => profile !== undefined);
      deferredGbuf = previous?.deferredGbuf;
      if (deferredProfile !== undefined && deferredGbuf === undefined) {
        const needExt = frame.hasDeferredExtended !== false;
        if (
          this.stagedDeferredGbuf !== null &&
          this.stagedDeferredGbuf.width === frame.width &&
          this.stagedDeferredGbuf.height === frame.height &&
          this.stagedDeferredGbuf.hasExtended === needExt
        ) {
          deferredGbuf = this.stagedDeferredGbuf.gbuf;
          this.stagedDeferredGbuf = null;
        } else {
          deferredGbuf = this.allocateDeferredGbufSet(frame.width, frame.height, needExt);
        }
      }
      deferredLocalDirect = previous?.deferredLocalDirect;
      if (deferredProfile?.localLights && deferredLocalDirect === undefined) {
        const localDirectBytes = frame.width * frame.height * OPAQUE_DEFERRED_LOCAL_DIRECT_BYTES;
        deferredLocalDirect = this.device.createTexture({
          label: "NativeSurface/deferred local direct FP16",
          size: [frame.width, frame.height],
          format: "rgba16float",
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
        });
        this.track(deferredLocalDirect, "texture", localDirectBytes);
      }
      hdr =
        previous?.ownedHdr ??
        frame.output ??
        this.device.createTexture({
          label: "NativeSurface/HDR",
          size: [frame.width, frame.height],
          format: "rgba16float",
          usage:
            GPUTextureUsage.STORAGE_BINDING |
            GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.COPY_SRC |
            GPUTextureUsage.COPY_DST |
            GPUTextureUsage.RENDER_ATTACHMENT
        });
      if (previous === null && hdr !== frame.output) {
        this.track(hdr, "texture", frame.width * frame.height * 8);
      }
      const geometryEntries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: settings } },
        { binding: 1, resource: { buffer: frame.geometry.completion } },
        { binding: 2, resource: { buffer: frame.geometry.residentClusters } },
        { binding: 4, resource: { buffer: frame.geometry.instances } },
        { binding: 5, resource: createNativeTextureView(frame.visibility) },
        { binding: 7, resource: createNativeTextureView(hdr) }
      ];
      if (deferredGbuf !== undefined) {
        geometryEntries.push(
          { binding: OPAQUE_DEFERRED_RT0_BINDING, resource: deferredGbuf.rt0View },
          { binding: OPAQUE_DEFERRED_RT1_BINDING, resource: deferredGbuf.rt1View },
          { binding: OPAQUE_DEFERRED_RT2_BINDING, resource: deferredGbuf.rt2View },
          { binding: OPAQUE_DEFERRED_RT3_BINDING, resource: deferredGbuf.rt3View }
        );
      }
      if (frame.reactive !== undefined) {
        geometryEntries.push({ binding: 8, resource: createNativeTextureView(frame.reactive) });
      }
      frame.geometry.banks.forEach((bank, index) =>
        geometryEntries.push({ binding: 11 + index, resource: { buffer: bank } })
      );
      if (frame.geometry.sourceInstances !== undefined) {
        geometryEntries.push({ binding: 16, resource: { buffer: frame.geometry.sourceInstances } });
      }
      if (frame.reflections) {
        geometryEntries.push({
          binding: 15,
          resource: {
            buffer: frame.reflections.receivers,
            size: frame.width * frame.height * sssrReceiverStride(frame.reflections.lobeCount)
          }
        });
      }
      const lightingEntries = [
        ...frame.lightingEntries.filter((entry) => entry.binding !== 4),
        { binding: 4, resource: { buffer: shadingView } }
      ];
      const routes: RouteState[] = [];
      frame.routes.forEach((route, bin) => {
        const pipeline = frame.publication.pipeline(route.programIndex);
        const descriptor = frame.publication.descriptor(route.programIndex);
        const constants =
          previous?.routeBuffers[bin]!.constants ?? buffer(16, new Uint32Array([bin, 0, 0, 0]));
        const program = frame.publication.entries.find(
          (entry) => entry.programIndex === route.programIndex
        )!.program;
        const inputs = previous?.routeBuffers[bin]!.inputs ?? buffer(Math.max(16, program.inputCount * 16));
        const entries: GPUBindGroupEntry[] = [
          { binding: 0, resource: { buffer: frame.publication.data } },
          { binding: 3, resource: { buffer: constants } },
          { binding: 4, resource: { buffer: inputs } }
        ];
        if (program.virtualTextures) {
          if (!frame.virtualFeedback) {
            throw new Error("Native VT program requires its frame feedback owner");
          }
          entries.push({ binding: 1, resource: { buffer: frame.virtualFeedback } });
        }
        if (bins.queue !== null) {
          entries.push({ binding: 2, resource: { buffer: bins.queue } });
        }
        const wind = frame.wind ?? this.graphics?.globalWind.bindings;
        if (descriptor.groups[2]!.some((entry) => entry.binding === 5)) {
          if (wind === undefined) {
            throw new Error("Wind-animated NativeSurface route requires GlobalWindField bindings");
          }
          entries.push(
            { binding: 5, resource: { buffer: wind.uniformBuffer } },
            { binding: 6, resource: wind.textureView },
            { binding: 7, resource: wind.sampler }
          );
        }
        const groups = [
          this.bindGroups.create(this.device, {
            layout: pipeline.layouts[0]!,
            entries: geometryEntries.filter((entry) => descriptor.groups[0]!.some((expected) => expected.binding === entry.binding))
          }),
          this.bindGroups.create(this.device, {
            layout: pipeline.layouts[1]!,
            entries: lightingEntries.filter((entry) =>
              descriptor.groups[1]!.some((expected) => expected.binding === entry.binding)
            )
          }),
          this.bindGroups.create(this.device, { layout: pipeline.layouts[2]!, entries }),
          this.bindGroups.create(this.device, {
            layout: pipeline.layouts[3]!,
            entries: route.materialEntries
          })
        ];
        routes.push({
          pipeline: pipeline.pipeline,
          groups,
          constants,
          inputs,
          ...(program.virtualTextures
            ? {
                feedback: {
                  layout: pipeline.layouts[2]!,
                  entries: entries.filter((entry) => entry.binding !== 1)
                }
              }
            : {})
        });
      });
      allocation ??= {
        deferredGbuf,
        deferredLocalDirect,
        width: frame.width,
        height: frame.height,
        publication: frame.publication,
        borrowedOutput: frame.output !== undefined,
        bins,
        settings,
        shadingView,
        resources,
        routeBuffers: routes.map(({ constants, inputs }) => ({ constants, inputs })),
        ownedHdr: frame.output === undefined ? hdr : null,
        lastDeferredFrameIndex: -1,
        references: 0
      };
      allocation.references++;
      return {
        geometry: frame.geometry,
        visibility: frame.visibility,
        depth: frame.depth,
        deferredProfile,
        deferredGbuf,
        deferredLocalDirect,
        deferredLightingEntries: lightingEntries,
        allocation,
        width: frame.width,
        height: frame.height,
        publication: frame.publication,
        bins,
        hdr,
        ownsHdr: frame.output === undefined,
        settings,
        shadingView,
        preExposure: frame.preExposure,
        camera: frame.camera,
        generationSource: frame.generationSource,
        resources,
        routes,
        identity,
        background: frame.background,
        reflectionReceivers: frame.reflections?.receivers,
        reflectionBytes: frame.reflections
          ? frame.width * frame.height * sssrReceiverStride(frame.reflections.lobeCount)
          : 0,
        reflectionLobeCount: frame.reflections?.lobeCount,
        reactive: frame.reactive,
        wind: frame.wind ?? this.graphics?.globalWind.bindings
      };
    } catch (error) {
      if (previous !== null) {
        throw error;
      }
      if (hdr !== frame.output) {
        if (hdr) {
          this.releaseResource(hdr);
        }
      }
      resources.forEach((resource) => this.releaseResource(resource));
      if (deferredGbuf !== undefined) {
        this.releaseResource(deferredGbuf.rt0);
        this.releaseResource(deferredGbuf.rt1);
        this.releaseResource(deferredGbuf.rt2);
        if (deferredGbuf.rt3 !== null) {
          this.releaseResource(deferredGbuf.rt3);
        }
      }
      if (deferredLocalDirect !== undefined) {
        this.releaseResource(deferredLocalDirect);
      }
      throw error;
    }
  }

  /** Pass 1 (G-Buffer-First): initialize targets and shade material bins into `deferred_gbuf` (or direct HDR for unlit/diagnostic). */
  encodeGBuffer(encoder: GPUCommandEncoder): void {
    if (!this.prepared || this.gbufferEncoded || this.encoded || this.preparedState === null) {
      throw new Error("NativeSurface.encodeGBuffer requires one encoding of a prepared frame");
    }
    const state = this.preparedState;
    this.tiles.assertEncoded();
    if (state.reflectionReceivers && state.deferredGbuf === undefined) {
      // Production deferred Pass 2B writes fresh flags for every pixel (valid and sky/non-deferred),
      // eliminating the full-buffer clearBuffer. Keep the full clear only for fused/diagnostic paths.
      encoder.clearBuffer(state.reflectionReceivers, 0, state.reflectionBytes);
    }
    if (state.deferredGbuf !== undefined) {
      // Pass 1 stamps a 7-bit frame tag into RT2.y[25..31] (bit 24 is ReceivesShadow);
      // hardware-clear 8 B/px RT2 only on fresh allocation, reset, or 128-frame epoch wraparound (99.2% skipped).
      const last = state.allocation.lastDeferredFrameIndex;
      const cur = this.currentFrameIndex;
      const alreadyCleared = this.scheme2bClearedFrameIndex === cur;
      const needsClear =
        !alreadyCleared && (last < 0 || cur <= last || (cur >>> 7) !== (last >>> 7));
      if (needsClear) {
        const clearGbuf = beginNativeRenderPass(encoder, 192, {
          label: "NativeSurface/SplitMRT RT2 tag epoch clear",
          colorAttachments: [
            {
              view: state.deferredGbuf.rt2View,
              loadOp: "clear",
              storeOp: "store",
              clearValue: { r: 0, g: 0, b: 0, a: 0 }
            }
          ]
        });
        clearGbuf.end();
      }
      state.allocation.lastDeferredFrameIndex = cur;
    }
    encoder.copyBufferToBuffer(state.preExposure, 0, state.settings, 60, 4);
    encoder.copyBufferToBuffer(
      state.camera,
      PACKED_CAMERA_TYPE.fields.find((field) => field.name === "view_projection_matrix_inverse")!.offset,
      state.settings,
      144,
      64
    );
    encoder.copyBufferToBuffer(
      state.camera,
      PACKED_CAMERA_TYPE.fields.find((field) => field.name === "view_projection_matrix")!.offset,
      state.settings,
      208,
      64
    );
    if (state.generationSource !== undefined) {
      encoder.copyBufferToBuffer(
        state.generationSource,
        VIEW_GEOMETRY_CONTROL_OFFSETS.generation,
        state.settings,
        44,
        4
      );
    }
    const target = state.hdr;
    const attachments: GPURenderPassColorAttachment[] = [];
    if (state.background !== undefined) {
      encoder.copyTextureToTexture({ texture: state.background }, { texture: target }, [
        state.width,
        state.height
      ]);
    } else if (state.bins.queue !== null || state.routes.length === 0 || state.deferredGbuf !== undefined) {
      attachments.push({
        view: createNativeTextureView(target),
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 1 }
      });
    }
    if (state.reactive !== undefined && state.deferredGbuf === undefined) {
      attachments.push({
        view: createNativeTextureView(state.reactive),
        loadOp: "clear",
        storeOp: "store",
        clearValue: this.finalPixel ? { r: 0, g: 1, b: 0, a: 0 } : { r: 0, g: 0, b: 0, a: 0 }
      });
    }
    if (attachments.length !== 0) {
      const initialize = beginNativeRenderPass(encoder, 192, {
        label: "NativeSurface/HDR and Aux initialization",
        colorAttachments: attachments
      });
      initialize.end();
    }
    const perBin = this.graphics?.diagnosticExperiment.nativeSurfaceBinTiming === true && state.routes.length > 1;
    let pass: GPUComputePassEncoder | null = null;
    for (const [bin, route] of state.routes.entries()) {
      if (pass === null || perBin) {
        pass?.end();
        pass = beginNativeComputePass(encoder, 193, { label: `NativeSurface/native winner shading${perBin ? ` bin ${bin}` : ""}` });
      }
      pass.setPipeline(route.pipeline);
      route.groups.forEach((group, index) => pass!.setBindGroup(index, group));
      if (state.bins.queue !== null) {
        pass.dispatchWorkgroupsIndirect(state.bins.queue, state.bins.indirectOffset(bin, 0));
      } else if (this.currentMicroDispatch !== undefined) {
        pass.dispatchWorkgroupsIndirect(
          this.currentMicroDispatch.buffer,
          this.currentMicroDispatch.denseOffset
        );
      } else {
        pass.dispatchWorkgroups(Math.ceil(state.width / 8), Math.ceil(state.height / 8));
      }
    }
    (pass ?? beginNativeComputePass(encoder, 193, { label: "NativeSurface/native winner shading" })).end();
    this.gbufferEncoded = true;
    if (state.deferredProfile === undefined) {
      this.encoded = true;
      recordNativeFact(encoder, "surface.programRoutes", state.routes.length);
      recordNativeFact(encoder, "surface.dispatchCommands", state.routes.length);
    }
  }

  /** Pass 2 (DeferredResolve): evaluate LocalLights + Sun/VSM + GI + IBL + ContactAO -> HDR/Reactive/SSSR. */
  encodeDeferredResolve(
    encoder: GPUCommandEncoder,
    resolve?: NativeSurfaceDeferredResolveInput
  ): void {
    if (!this.prepared || !this.gbufferEncoded || this.preparedState === null) {
      throw new Error("NativeSurface.encodeDeferredResolve requires encodeGBuffer first");
    }
    const state = this.preparedState;
    if (state.deferredProfile === undefined) {
      // Non-deferred (unlit/diagnostic/bootstrap): already completed in encodeGBuffer.
      this.encoded = true;
      return;
    }
    if (this.encoded) {
      throw new Error("NativeSurface.encodeDeferredResolve already encoded for this frame");
    }
    if (state.deferredGbuf !== undefined && state.reactive !== undefined) {
      let lightingEntries: readonly GPUBindGroupEntry[];
      if (resolve?.lightingEntries !== undefined) {
        const merged = [
          ...resolve.lightingEntries.filter((entry) => entry.binding !== 4),
          { binding: 4, resource: { buffer: state.shadingView } }
        ];
        const has = (binding: number) => merged.some((entry) => entry.binding === binding);
        if (!has(NATIVE_LOCAL_CONTACT_SHADOW_BINDING)) {
          merged.push(this.neutralLocalContactShadowEntry);
        }
        if (!has(NATIVE_GI_OCT_BINDING) || !has(NATIVE_GI_PROBE_GEOM_BINDING)) {
          for (const entry of this.neutralGiOctSpecularEntries) {
            if (!has(entry.binding)) merged.push(entry);
          }
        }
        if (!has(NATIVE_LTC_LUT_BINDING)) {
          merged.push(this.ltcGgxLutBindingEntry);
        }
        if (!has(NATIVE_LOCAL_VSM_SAMPLER_BINDING)) {
          merged.push(this.localVsmCompareSamplerEntry);
        }
        lightingEntries = merged;
      } else {
        lightingEntries = state.deferredLightingEntries;
      }
      this.deferredLighting.encode(encoder, {
        profile: state.deferredProfile,
        width: state.width,
        height: state.height,
        settings: state.settings,
        deferredGbuf: state.deferredGbuf,
        deferredLocalDirect: state.deferredLocalDirect,
        depth: state.depth,
        depthPyramid: resolve?.depthPyramid ?? this.currentDepthPyramid,
        bendSssMask: resolve?.bendSssMask ?? this.currentBendSssMask,
        hdr: state.hdr,
        reactive: state.reactive,
        lightingEntries,
        hasActiveSunShadows: resolve?.hasActiveSunShadows ?? this.currentHasActiveSunShadows,
        hasActiveLocalPassWork: resolve?.hasActiveLocalLightWork ?? this.currentHasActiveLocalLightWork,
        hasActiveLocalShadows: resolve?.hasActiveLocalShadows ?? this.currentHasActiveLocalShadows,
        hasActiveLocalContactShadows:
          resolve?.hasActiveLocalContactShadows ?? this.currentHasActiveLocalContactShadows,
        reflectionReceivers: resolve?.reflectionReceivers ?? state.reflectionReceivers,
        reflectionLobeCount: resolve?.reflectionLobeCount ?? state.reflectionLobeCount,
        reflectionMaxAlpha: resolve?.reflectionMaxAlpha ?? this.currentReflectionMaxAlpha
      });
    }
    this.encoded = true;
    recordNativeFact(encoder, "surface.programRoutes", state.routes.length);
    recordNativeFact(encoder, "surface.dispatchCommands", state.routes.length);
  }

  encode(encoder: GPUCommandEncoder): void {
    this.encodeGBuffer(encoder);
    if (!this.encoded) {
      this.encodeDeferredResolve(encoder);
    }
  }

  /** Macro dependency seam; callers declare every upstream product, including provider writes. */
  addToGraph(
    graph: FrameGraph,
    dependencies: readonly ResourceId[],
    reactive?: ResourceId,
    temporal?: { seed: ResourceId; identity: ResourceId }
  ): NativeSurfaceGraphProducts {
    if (!this.prepared) {
      throw new Error("NativeSurface frame must be prepared before graph construction");
    }
    if (this.reactive !== (reactive !== undefined)) {
      throw new Error("NativeSurface graph must declare every demanded reactive output");
    }
    if (this.finalPixel !== (temporal !== undefined)) {
      throw new Error("Surface graph must declare both Seed and identity writers");
    }
    const state = this.preparedState;
    const hdr = graph.import_resource(
      "NativeSurface/HDR",
      { kind: "imported", domain: "internal-full" },
      this.hdr
    );
    const pass = graph.add("NativeSurface/native opaque", {}, (_data, _resources, context) => {
      const encoder = resolveGpuEncoder(context);
      if (encoder === undefined) {
        throw new Error("NativeSurface requires the frame's GPU command encoder");
      }
      if (this.preparedState !== state) {
        throw new Error("NativeSurface graph resources changed; rebuild the extent binding recipe");
      }
      this.tiles.encode(encoder);
      this.encode(encoder);
    });
    dependencies.forEach((resource) => pass.read(resource));
    const output = pass.write(hdr);
    const reactiveOutput = reactive === undefined ? undefined : pass.write(reactive);
    return Object.freeze({
      hdr: output,
      reactive: reactiveOutput,
      seed: temporal ? pass.write(temporal.seed) : undefined,
      identity: temporal ? pass.write(temporal.identity) : undefined
    });
  }

  commit(completion: Promise<void>): void {
    if (!this.prepared || !this.encoded || this.preparedState === null) {
      throw new Error("NativeSurface commit requires an encoded frame and its real submission fence");
    }
    const previous = this.state;
    this.tiles.commit(completion);
    this.state = this.preparedState;
    for (let index = this.roleStates.length - 1; index >= 0; index--) {
      if (this.roleStates[index]!.allocation !== this.state.allocation) {
        this.release(this.roleStates.splice(index, 1)[0]!);
      }
    }
    if (!this.roleStates.includes(this.state)) {
      this.state.allocation.references++;
      this.roleStates.push(this.state);
      if (this.roleStates.length > 8) {
        this.release(this.roleStates.shift()!);
      }
    }
    if (previous !== null && previous !== this.state) {
      this.retire(previous);
    }
    this.lastCompletion = completion;
    this.preparedState = null;
    this.prepared = false;
    this.encoded = false;
    this.gbufferEncoded = false;
    this.scheme2bClearedFrameIndex = -1;
    this.currentMicroDispatch = undefined;
  }

  abort(): void {
    this.tiles.abort();
    this.scheme2bClearedFrameIndex = -1;
    this.currentMicroDispatch = undefined;
    if (this.preparing) {
      ++this.prepareEpoch;
      return;
    }
    if (!this.prepared) {
      return;
    }
    if (this.preparedState !== null) {
      this.preparedState.allocation.lastDeferredFrameIndex = -1;
      if (this.preparedState !== this.state) {
        this.release(this.preparedState);
      }
    }
    this.preparedState = null;
    this.prepared = false;
    this.encoded = false;
    this.gbufferEncoded = false;
  }

  invalidate(): void {
    if (this.prepared || this.preparing) {
      throw new Error("NativeSurface cannot invalidate an active frame");
    }
    // No Surface history/cache exists. Temporal/effect owners invalidate their own products.
  }

  /** Retire the unused scene working set after an empty replacement submits.
   * Pipelines remain reusable; prior snapshots retain bindings until last use. */
  releaseFrameResources(): void {
    if (this.prepared || this.preparing || this.destroyed) {
      throw new Error("NativeSurface release requires a live frame boundary");
    }
    this.bindGroups.clear();
    this.deferredLighting.releaseFrameResources();
    this.tiles.releaseFrameResources();
    if (this.stagedDeferredGbuf !== null) {
      const staged = this.stagedDeferredGbuf.gbuf;
      this.stagedDeferredGbuf = null;
      const releaseStale = () => this.releaseDeferredGbufSet(staged);
      void this.lastCompletion.then(releaseStale, releaseStale);
    }
    this.scheme2bClearedFrameIndex = -1;
    this.currentMicroDispatch = undefined;
    for (const state of this.roleStates.splice(0)) {
      this.release(state);
    }
    if (this.state !== null) {
      const state = this.state;
      this.state = null;
      this.retire(state);
    }
  }

  private track(resource: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number): void {
    const handle = this.graphics?.resource_accounting.created(
      { kind, category: "transient", owner: "NativeSurface", bytes, label: resource.label },
      resource
    );
    if (handle) {
      this.accountingHandles.set(resource, handle);
    }
  }

  private releaseResource(resource: GPUBuffer | GPUTexture): void {
    resource.destroy();
    const handle = this.accountingHandles.get(resource);
    if (handle) {
      this.graphics?.resource_accounting.destroyed(handle);
      this.accountingHandles.delete(resource);
    }
  }

  private release(state: ExtentState): void {
    const allocation = state.allocation;
    allocation.references--;
    if (allocation.references === 0) {
      if (allocation.ownedHdr !== null) {
        this.releaseResource(allocation.ownedHdr);
      }
      if (allocation.deferredGbuf !== undefined) {
        this.releaseResource(allocation.deferredGbuf.rt0);
        this.releaseResource(allocation.deferredGbuf.rt1);
        this.releaseResource(allocation.deferredGbuf.rt2);
        if (allocation.deferredGbuf.rt3 !== null) {
          this.releaseResource(allocation.deferredGbuf.rt3);
        }
      }
      if (allocation.deferredLocalDirect !== undefined) {
        this.releaseResource(allocation.deferredLocalDirect);
      }
      allocation.resources.forEach((resource) => this.releaseResource(resource));
    }
  }

  private retire(state: ExtentState): void {
    this.retired.set(state, (this.retired.get(state) ?? 0) + 1);
    const resources: (GPUBuffer | GPUTexture)[] = [...state.resources];
    if (state.ownsHdr) {
      resources.push(state.hdr);
    }
    if (state.allocation.deferredGbuf !== undefined) {
      resources.push(
        state.allocation.deferredGbuf.rt0,
        state.allocation.deferredGbuf.rt1,
        state.allocation.deferredGbuf.rt2
      );
      if (state.allocation.deferredGbuf.rt3 !== null) {
        resources.push(state.allocation.deferredGbuf.rt3);
      }
    }
    if (state.allocation.deferredLocalDirect !== undefined) {
      resources.push(state.allocation.deferredLocalDirect);
    }
    for (const resource of this.state?.allocation === state.allocation ? [] : resources) {
      const handle = this.accountingHandles.get(resource);
      if (handle) {
        this.graphics?.resource_accounting.setRetired(handle, true);
      }
    }
    const complete = (): void => {
      const remaining = this.retired.get(state)! - 1;
      if (remaining === 0) {
        this.retired.delete(state);
      } else {
        this.retired.set(state, remaining);
      }
      this.release(state);
    };
    void this.lastCompletion.then(complete, complete);
  }

  destroy(): void {
    this.bindGroups.clear();
    this.tiles.destroy();
    this.deferredLighting.destroy();
    for (const state of this.roleStates.splice(0)) {
      this.release(state);
    }
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    const releaseNeutral = () => {
      this.neutralBuffers.forEach((buffer) => this.releaseResource(buffer));
      this.neutralTextures.forEach((texture) => this.releaseResource(texture));
      this.neutralBuffers = [];
      this.neutralTextures = [];
      this.neutralEntries = null;
      if (this.neutralEnvironmentTexture !== null) {
        this.releaseResource(this.neutralEnvironmentTexture);
        this.neutralEnvironmentTexture = null;
      }
      this.neutralEnvironmentEntries = null;
      this.neutralGiTextures?.forEach((texture) => this.releaseResource(texture));
      this.neutralGiTextures = null;
      this.neutralGi = null;
      this.neutralSourceBuffers?.forEach((buffer) => this.releaseResource(buffer));
      this.neutralSourceBuffers = null;
      this.neutralSurfaceWeatherBuffers?.forEach((buffer) => this.releaseResource(buffer));
      this.neutralSurfaceWeatherBuffers = null;
      this.neutralSurfaceWeather = null;
      if (this.neutralCanopyVolumeBuffer !== null) {
        this.releaseResource(this.neutralCanopyVolumeBuffer);
        this.neutralCanopyVolumeBuffer = null;
      }
      this.neutralCanopyVolume = null;
      if (this.neutralLocalContactTexture !== null) {
        this.releaseResource(this.neutralLocalContactTexture);
        this.neutralLocalContactTexture = null;
      }
      this.neutralLocalContactEntry = null;
      if (this.neutralGiOctTexture !== null) {
        this.releaseResource(this.neutralGiOctTexture);
        this.neutralGiOctTexture = null;
      }
      if (this.neutralGiProbeGeomBuffer !== null) {
        this.releaseResource(this.neutralGiProbeGeomBuffer);
        this.neutralGiProbeGeomBuffer = null;
      }
      this.neutralGiOctEntries = null;
      if (this.ltcGgxLutBuffer !== null) {
        this.releaseResource(this.ltcGgxLutBuffer);
        this.ltcGgxLutBuffer = null;
      }
      this.ltcGgxLutEntry = null;
      if (this.ltcGgxLutTexture !== null) {
        this.releaseResource(this.ltcGgxLutTexture);
        this.ltcGgxLutTexture = null;
      }
      this.ltcGgxLutHardwareBindEntries = null;
      this.localVsmCompareEntry = null;
      if (this.dummyDeferredRt3 !== null) {
        this.dummyDeferredRt3.destroy();
        this.dummyDeferredRt3 = null;
      }
      this.dummyDeferredRt3View = null;
      if (this.stagedDeferredGbuf !== null) {
        this.releaseDeferredGbufSet(this.stagedDeferredGbuf.gbuf);
        this.stagedDeferredGbuf = null;
      }
      this.scheme2bClearedFrameIndex = -1;
      this.currentMicroDispatch = undefined;
    };
    void this.lastCompletion.then(releaseNeutral, releaseNeutral);
    ++this.prepareEpoch;
    this.prepared = false;
    if (this.preparedState !== null) {
      this.preparedState.allocation.lastDeferredFrameIndex = -1;
      if (this.preparedState !== this.state) {
        this.release(this.preparedState);
      }
    }
    this.preparedState = null;
    if (this.state !== null) {
      const state = this.state;
      this.state = null;
      this.retire(state);
    }
  }
}

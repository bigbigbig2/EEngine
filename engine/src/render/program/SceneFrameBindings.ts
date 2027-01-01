import type { SceneTransportFrame } from "../transport/SceneTransportFrame.js";
import { ambientOcclusionConsumer } from "../ao/AmbientOcclusionSettings.js";
import type { PerspectiveCamera } from "../../camera/PerspectiveCamera.js";
import type { GPUTextureContext } from "../../gpu/GPUTextureContext.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { HierarchicalZBuffer } from "../HierarchicalZBuffer.js";
import type { GPUViewContext } from "../ViewContext.js";
import type { PackedVisibilityJob } from "../features/VisibilityFeature.js";
import type { NativeTaaRuntime } from "../temporal/NativeTaaRuntime.js";
import type { NativeTemporalSeed } from "../temporal/NativeTemporalSeed.js";
import type { GpuRadiometryPass } from "../temporal/GpuRadiometryPass.js";
import type { PreExposureContract } from "../RadiometryContract.js";
import { frameTemporalPolicy, type SceneFrameShape } from "./SceneFrameShape.js";
import type { UnifiedShadowSystem } from "../shadows/UnifiedShadowSystem.js";
import type { LocalVsmFramePlan } from "../vsm/LocalVsmDirector.js";
import type { AmbientOcclusionSettings } from "../ao/AmbientOcclusionSettings.js";
import type { VirtualTextureResidency } from "../../gpu/VirtualTextureResidency.js";

/** Only physical, frame-local objects belong here; none enter the topology key. */
export type SceneFrameBindings = Readonly<{
  kind: "scene";
  virtualTextures?: VirtualTextureResidency | null;
  deviceEpoch: number;
  diagnosticsCounterBuffer?: GPUBuffer;
  frameIndex: number;
  cameraRevision: number;
  sceneRevision: number;
  instanceRevision: number;
  job: PackedVisibilityJob;
  camera: PerspectiveCamera;
  view: GPUViewContext;
  hzb: HierarchicalZBuffer;
  depth: GPUTextureContext;
  previousDepth?: GPUTextureContext;
  swapchain: GPUTextureView;
  runtime: GpuRenderWorldRuntime;
  preExposure: PreExposureContract;
  ambientOcclusion: Readonly<AmbientOcclusionSettings>;
  /** Actual shared geometry/camera history reset for the view. */
  historyReset: boolean;
  nativeTaa: NativeTaaRuntime;
  temporalSeed: NativeTemporalSeed;
  /** Successful submissions for this View, independent of other View renders. */
  aoSampleIndex: number;
  radiometry: GpuRadiometryPass;
  /** Visible authored HDR background controls; independent from material IBL. */
  authoredBackground: Readonly<import("../environment/InternalAuthoredSolarDisc.js").EnvironmentResolveControls>;
  displayToneMapping?: import("../post/PostProcessSettings.js").ToneMappingMode;
  postProcess?: Readonly<import("../post/PostProcessSettings.js").PostProcessSettings>;
  postProcessFrameIndex?: number;
  /** View sample index (`state.frameCount` prior to commit) for G-6 `present.input` capture tap staleness check. */
  presentCaptureFrameIndex?: number;
  postProcessActualFps?: number;
  displayExposure?: number;
  lightingEnvironmentRevision: number;
  transport: SceneTransportFrame;
  /** Wave 5.1 272 B AmbientFillUniform buffer containing folded macro bounce RectAreaLights. */
  ambientFillUniform?: GPUBuffer;
  /** Reset ReSTIR DI temporal reservoirs on camera cut / history invalidation. */
  restirReset?: boolean;
  /** Current frame sub-pixel jitter in internal pixels (used for < 1.00x Separate Translucency composite). */
  frameJitter?: readonly [number, number];
  /** Unjittered projection * view (column-major mat4x4f) for 1.00x Post-TSR Separate Translucency alignment. */
  unjitteredViewProj?: Float32Array<ArrayBuffer>;
  localLightCounters: GPUBuffer;
  lightingSunRevision: number;
  fog?: import("../environment/FogView.js").FogFrame | null;
  fogOwner?: import("../environment/FogView.js").FogView;
  sharedShadowVolumeOwner?: import("../lighting/SharedShadowVolumePass.js").SharedShadowVolumePass;
  /** Actual source-shadow demand of a published lit forward receiver, independent of GI. */
  forwardShadowDemand?: boolean;
  /** Intentional renderer visibility policy, not the readiness of any VSM/query. */
  forwardVisibilityEnabled?: boolean;
  transparentCasterBounds?: import("../lighting/SunShadowPass.js").TransparentShadowCasterBounds | null;
  /** True when at least one active shadowed local light's range overlaps transparentCasterBounds. */
  localLightsOverlapTransparentCasters?: boolean;
  /** Actual independent source closure + source-local cast-shadow demand (irrespective of a VSM slot). */
  independentSourceShadowsRequired?: boolean;
  /** Actual active authored emitter cast-shadow demand, independent of surface closure and VSM slots. */
  authoredSourceShadowsRequired?: boolean;
  /** True when at least one rigid scene instance moved on this frame. */
  hasMovingInstances?: boolean;
  /** World-space union AABB (old + new) of moving instances on this frame for localized shadow-cone updates. */
  movingCasterBounds?: import("../lighting/SunShadowPass.js").MovingShadowCasterBounds | null;
  /** Conservative upper bound (meters) on distance from camera to any frustum-visible receiver AABB. */
  maxVisibleReceiverDistM?: number;
  /** True when GPU auto-exposure is active (pre-exposure buffer can vary frame-to-frame). */
  autoExposureEnabled?: boolean;
  precipitationOcclusion?: import("../environment/PrecipitationOcclusionPass.js").PrecipitationOcclusionFrame | null;
  precipitationOcclusionOwner?: import("../environment/PrecipitationOcclusionPass.js").PrecipitationOcclusionPass;
  precipitation?: import("../environment/PrecipitationPass.js").PrecipitationFrame | null;
  precipitationOwner?: import("../environment/PrecipitationPass.js").PrecipitationPass;
  lightningBolt?: import("../environment/LightningBoltPass.js").LightningBoltFrame | null;
  lightningBoltOwner?: import("../environment/LightningBoltPass.js").LightningBoltPass;
  environmentSnapshot?: Omit<import("../environment/PhysicalEnvironmentState.js").PhysicalEnvironmentSnapshot, "generation">;
  clouds?: import("../environment/CloudView.js").CloudView;
  /** Unified 4096x4096 Shadow Atlas owner (Sun CSM + Cached Local Shadow Atlas); null when shadows are disabled. */
  unifiedShadows: UnifiedShadowSystem | null;
  /** Frame-local Sun CSM parameters. */
  unifiedShadowSun: Readonly<{
    readonly active: boolean;
    readonly sunDirectionToLight: readonly [number, number, number];
    readonly tanSunAngularRadius: number;
    readonly staticSceneVersion: number;
    readonly streamingContentRevision: number;
    readonly windTicked: boolean;
    readonly forceRefresh: boolean;
  }> | null;
  localVsm?: LocalVsmFramePlan | null;
  localVsmCamera?: Readonly<{
    inverseViewProjection: ArrayLike<number>;
    position: readonly [number, number, number];
    tanHalfFovY: number;
  }>;
  finalizeVirtualTexture: boolean;
}>;

/** Guard actual late-bound resources at the compiled graph boundary. No second
 * product graph or per-frame duplicate material membership reconstruction. */
export function assertSceneFrameBindings(shape: SceneFrameShape, bindings: SceneFrameBindings): void {
  const r=shape.request;
  const {runtime,job,view,depth}=bindings;
  if(bindings.transport.lights!==view.environment.lights)throw new Error('Transport does not borrow the current world light facts');
  const native=runtime.nativeMaterials;
  if(!native || job.runtime!==runtime || r.capabilityProfile!==String(bindings.deviceEpoch) ||
     job.width!==r.internalWidth || job.height!==r.internalHeight ||
     view.width!==r.internalWidth || view.height!==r.internalHeight ||
     view.camera.camera!==bindings.camera || view.hierarchical_z_buffer!==bindings.hzb ||
     depth.width!==r.internalWidth || depth.height!==r.internalHeight || depth.format!=="depth32float") {
    throw new Error("Scene frame graph received mismatched world/view resources");
  }
  if((job.virtualGeometry??null)!==runtime.virtualGeometry ||
     (runtime.virtualGeometry!==null)!==r.virtualGeometry ||
     (runtime.virtualGeometry?.banks.length??0)!==r.virtualBankCount ||
     (bindings.virtualTextures?.resources.length??0)!==(r.virtualTextureBanks??0) ||
     job.prepared.currentHzbLateRecheck!==r.currentHzbLateRecheck) {
    throw new Error("Scene frame geometry/texture binding layout changed");
  }
  if(native.ambientOcclusionProfile!==ambientOcclusionConsumer(bindings.ambientOcclusion)) throw new Error("Native material and AO profile disagree");
  if(shape.directLighting!==(bindings.transport.localLightWork!==null) || shape.directLighting!==(bindings.transport.finalPixelLighting!==null)){
    throw new Error("Scene direct-light producer has no current publication");
  }
  if(bindings.transport.finalPixelLighting && bindings.transport.localLightWork){
    const l=bindings.transport.localLightWork, f=bindings.transport.finalPixelLighting;
    const lookup=l.lookupBinding;
    if(lookup.buffer!==f.buffer||lookup.offset!==f.plan.lookupOffset||lookup.size!==f.plan.lookupBytes||
       l.request.frameIndex!==bindings.frameIndex||l.request.deviceEpoch!==bindings.deviceEpoch||
       l.request.publication.buffer!==bindings.transport.lights.buffer_data||
       l.request.publication.revision!==bindings.transport.lights.publicationRevision){
      throw new Error("Scene direct-light data does not match current light publication");
    }
  }
  if(shape.buildHzb){
    const current=bindings.hzb.getCurrentTexture(),previous=bindings.hzb.getPreviousTexture();
    const w=Math.max(1,r.internalWidth>>>1),h=Math.max(1,r.internalHeight>>>1);
    if(current.width!==w||current.height!==h||current.format!=="rg32float"||
       (r.previousHzb&&(previous===current||previous.width!==w||previous.height!==h||previous.format!=="rg32float"))){
      throw new Error("HZB backing differs from compiled graph");
    }
  }
  if((bindings.transport.environment!==null)!==r.physicalEnvironment || bindings.authoredBackground.source!==r.environmentSource ||
     (shape.shadowDemand&&bindings.unifiedShadows===null))throw new Error("Scene environment/shadow producer is missing");
  if(r.hasLit&&!r.bootstrapShading&&r.environmentSource==="physical"&&!bindings.transport.environment?.ibl){
    throw new Error("Physical environment requires a current IBL product");
  }
  if(frameTemporalPolicy(r)!=="bypass")bindings.nativeTaa.assertPreparedFrame(r.internalWidth,r.internalHeight,r.outputWidth,r.outputHeight);
  bindings.temporalSeed.assertPreparedFrame(r.internalWidth,r.internalHeight);
  if(r.precipitationOcclusion&&(!bindings.precipitationOcclusion||!bindings.precipitationOcclusionOwner) ||
     r.precipitation&&(!bindings.precipitation||!bindings.precipitationOwner) ||
     r.lightningBolt&&(!bindings.lightningBolt||!bindings.lightningBoltOwner)) {
    throw new Error("Requested weather producer is missing");
  }
}

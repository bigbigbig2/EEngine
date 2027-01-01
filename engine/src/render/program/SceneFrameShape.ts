import type { EnvironmentSource } from "../environment/PhysicalEnvironmentState.js";
import { captureTapArmed } from "../../devtools/CaptureTaps.js";
import { isNativeSurfaceRgbDebugMode, nativeSurfaceDebugMode } from "../../debug/NativeSurfaceDebug.js";
import { AO_PROFILES, type AmbientOcclusionMode } from "../ao/AmbientOcclusionSettings.js";
import { isRenderableRenderDebugView, RenderDebugView as RenderDebugViewValue, type RenderDebugView } from "../../debug/RenderDebugView.js";

export type FrameAoProfile = "off" | AmbientOcclusionMode;
export type FrameVsmProfile = "off" | "vsm-directional-high" | "vsm-directional-bounded" | "shadow-disabled";

/** Actual graph topology and layouts only. Current source data and resource
 * bindings are late-bound, not encoded into a redundant logical product graph. */
export type SceneFrameRequest = Readonly<{
  outputWidth: number;
  outputHeight: number;
  outputFormat: GPUTextureFormat;
  capabilityProfile: string;
  kind: "scene";
  internalWidth: number;
  internalHeight: number;
  virtualGeometry: boolean;
  virtualBankCount: number;
  virtualTextureBanks?: number;
  previousHzb: boolean;
  currentHzbLateRecheck: boolean;
  activeSets: readonly number[];
  /** Union of the texture banks referenced by the active resident sets. */
  textureBankMask?: number;
  hasLit: boolean;
  bootstrapShading?: boolean;
  hasOpaqueLit?: boolean;
  hasTransparency?: boolean;
  /** True when at least one BLEND instance uses on-demand Layered OIT (`transparency_order === "oit"`). */
  hasOit?: boolean;
  /** Actual previously observed OIT fragment admission; compiled graph extent. */
  oitArenaBytes?:number;
  /** True when at least one BLEND instance uses Post-TSR Separate Translucency (`transparency_order === "separate"`). */
  hasSeparateTranslucency?: boolean;
  /** True when distant macro-tree Octahedral Impostors are active for this scene. */
  hasImpostors?: boolean;
  /** True when Channel B procedural GPU ground-cover layers are active for this scene. */
  hasGroundCover?: boolean;
  /** True when Card H2 SunShadowPass (0-25 cm groundCoverDepth + CWBVH-8/VSM 2.0 + SIGMA-Pyramid) is active. */
  hasSunShadow?: boolean;
  aoProfile?: FrameAoProfile;
  shadowProfile?: FrameVsmProfile;
  /** Scheme A Local Light VSM (PointLight 6-face + SpotLight 1-face). */
  localShadows?: boolean;
  physicalEnvironment: boolean;
  aerialPerspective?: boolean;
  clouds?: boolean;
  fog?: boolean;
  /** Current authored non-neutral froxel extinction side product, internal profile. */
  fogRgbExtinction?:boolean;
  precipitationOcclusion?: boolean;
  precipitation?: boolean;
  lightningBolt?: boolean;
  environmentSource: EnvironmentSource;
  /** Perf-host diagnostic: keep the semantic reconstruction edge but bypass FSR3 passes. */
  fsr3Enabled?: boolean;
  /** Perf-host diagnostic: keep the semantic bloom edge but bypass Bloom passes. */
  bloomEnabled?: boolean;
  /** Optional Takram-style optical lens flare (halo, glare, ghosts) chained onto Bloom/up0. */
  lensFlareEnabled?: boolean;
  /** Optional UE5 64x36x32 3D Bilateral Grid Local Exposure & Clarity fused into Uber Present. */
  localExposureEnabled?: boolean;
  /** Optional Post-FSR3 UE5 Diaphragm Depth of Field (output domain). */
  depthOfFieldEnabled?: boolean;
  /** Optional Post-FSR3 McGuire 2012/2014 Velocity Motion Blur (output domain). */
  motionBlurEnabled?: boolean;
  capturePhysicalComposite?: boolean;
  /** Optional final debug resolve. `none` keeps the production presentation. */
  debugView?: RenderDebugView;
}>;

export type SceneFrameShape = Readonly<{
  request: SceneFrameRequest;
  key: string;
  directLighting: boolean;
  buildHzb: boolean;
  shadowDemand: boolean;
  environmentResolve: boolean;
}>;

/** Physical reconstruction policy; a domain has exactly one color writer. */
export function frameTemporalPolicy(request: {
  internalWidth: number;
  internalHeight: number;
  outputWidth: number;
  outputHeight: number;
  fsr3Enabled?: boolean;
}): "native" | "upscale" | "bypass" {
  const native =
    request.internalWidth === request.outputWidth && request.internalHeight === request.outputHeight;
  if (request.fsr3Enabled === false) {
    if (!native) {
      throw new Error("Temporal bypass requires equal internal and output extents");
    }
    return "bypass";
  }
  return native ? "native" : "upscale";
}

/** True when scene uses G-Buffer-First split (`NativeSurface/GBuffer` -> AO/GI -> `DeferredResolve`). */
export function frameUsesDeferredGBuffer(request: {
  hasLit: boolean;
  bootstrapShading?: boolean;
  hasOpaqueLit?: boolean;
  activeSets: readonly number[];
  debugView?: RenderDebugView;
}): boolean {
  const debugMode = nativeSurfaceDebugMode(request.debugView);
  return (
    request.hasLit &&
    !request.bootstrapShading &&
    (request.hasOpaqueLit ?? request.hasLit) &&
    request.activeSets.length > 0 &&
    (debugMode === 0 || isNativeSurfaceRgbDebugMode(debugMode))
  );
}

export function frameHasOit(request: {
  hasTransparency?: boolean;
  hasOit?: boolean;
  hasSeparateTranslucency?: boolean;
}): boolean {
  if (request.hasOit !== undefined) return request.hasOit;
  return (
    !!request.hasTransparency &&
    !request.hasSeparateTranslucency
  );
}

export function frameHasSeparateTranslucency(request: {
  hasSeparateTranslucency?: boolean;
}): boolean {
  return request.hasSeparateTranslucency === true;
}

/** True when Native TAA / Native TSR consumes Seed/response/identity inline without a separate mask pass. */
export function frameUsesInlineTemporalClassification(request: {
  internalWidth: number;
  internalHeight: number;
  outputWidth: number;
  outputHeight: number;
  fsr3Enabled?: boolean;
  hasTransparency?: boolean;
  hasOit?: boolean;
  hasSeparateTranslucency?: boolean;
  clouds?: boolean;
  debugView?: RenderDebugView;
}): boolean {
  const policy = frameTemporalPolicy(request);
  const temporalDebug =
    request.debugView === RenderDebugViewValue.Velocity ||
    request.debugView === RenderDebugViewValue.HistoryValidity ||
    request.debugView === RenderDebugViewValue.Reactive;
  return policy !== "bypass" && !frameHasOit(request) && !request.clouds && !temporalDebug;
}

export function sceneFrameShape(input: SceneFrameRequest): SceneFrameShape {
  for (const extent of [input.internalWidth, input.internalHeight, input.outputWidth, input.outputHeight]) {
    if (!Number.isSafeInteger(extent) || extent < 1) throw new RangeError("Frame extent must be positive");
  }
  const activeSets = Array.from(new Set(input.activeSets)).sort((a,b)=>a-b);
  if (activeSets.some(id=>!Number.isInteger(id)||id<0||id>0xffffffff)) throw new RangeError("Invalid resident set");
  if (!Number.isInteger(input.virtualBankCount) || input.virtualBankCount<0 || (!input.virtualGeometry && input.virtualBankCount!==0)) {
    throw new RangeError("Virtual geometry banks do not match active layout");
  }
  if (!Number.isInteger(input.virtualTextureBanks??0) || (input.virtualTextureBanks??0)<0 || (input.virtualTextureBanks??0)>6) {
    throw new RangeError("Invalid virtual texture bank union");
  }
  if(input.environmentSource==="physical"&&!input.physicalEnvironment) throw new Error("Physical sky requires the atmosphere owner");
  const aoProfile=input.aoProfile??"off";
  if(aoProfile!=="off"&&(!Object.hasOwn(AO_PROFILES,aoProfile)||!input.hasLit||activeSets.length===0)) throw new Error("AO requires a supported lit surface consumer");
  const shadowProfile=input.shadowProfile??"off";
  const shadowDemand=shadowProfile==="vsm-directional-high"||shadowProfile==="vsm-directional-bounded";
  if(shadowDemand&&!input.physicalEnvironment)throw new Error("Directional shadow requires physical sun");
  const debugView=input.debugView??RenderDebugViewValue.None;
  if(debugView!==RenderDebugViewValue.None&&!isRenderableRenderDebugView(debugView))throw new Error("Unsupported debug view: "+debugView);
  const hasOit=frameHasOit(input),hasSeparateTranslucency=frameHasSeparateTranslucency(input);
  const request=Object.freeze({
    ...input,
    activeSets:Object.freeze(activeSets),
    hasTransparency:hasOit||hasSeparateTranslucency,
    hasOit,hasSeparateTranslucency,
    textureBankMask:input.textureBankMask??0xffff,aoProfile,shadowProfile,debugView,
    fsr3Enabled:input.fsr3Enabled!==false,bloomEnabled:input.bloomEnabled!==false,
    lensFlareEnabled:input.lensFlareEnabled===true,localExposureEnabled:input.localExposureEnabled===true,
    depthOfFieldEnabled:input.depthOfFieldEnabled===true,motionBlurEnabled:input.motionBlurEnabled===true,
    capturePhysicalComposite:captureTapArmed("physical.composite"),
  });
  return Object.freeze({
    request, key:JSON.stringify(request),
    directLighting:(request.hasLit&&!request.bootstrapShading)||Boolean(request.fog),
    buildHzb:request.previousHzb||request.currentHzbLateRecheck||aoProfile!=="off",
    shadowDemand,
    environmentResolve:hasOit||request.physicalEnvironment||request.environmentSource!=="none",
  });
}

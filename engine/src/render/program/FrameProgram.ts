import type { EnvironmentSource } from "../environment/PhysicalEnvironmentState.js";
import { captureSceneFieldCandidate } from "../../devtools/CaptureOverrides.js";
import { captureTapArmed } from "../../devtools/CaptureTaps.js";
import { nativeSurfaceDebugMode } from "../../debug/NativeSurfaceDebug.js";
import { AO_PROFILES, type AmbientOcclusionMode } from "../ao/AmbientOcclusionSettings.js";
import { isSssrProfile, type SssrProfile } from "../reflections/SssrAbi.js";
import type { ScreenSpaceReflectionResolution } from "../reflections/ScreenSpaceReflectionsSettings.js";
import type { GlobalIlluminationProfile } from "../gi/GlobalIlluminationSettings.js";
/** The finite set of products with real Module A producers and consumers. */
import type { RenderDebugView } from "../../debug/RenderDebugView.js";
import {
  isRenderableRenderDebugView,
  RenderDebugView as RenderDebugViewValue,
} from "../../debug/RenderDebugView.js";

export type FrameProduct =
  | "swapchain"
  | "display-color"
  | "reconstructed-color"
  | "bloom-hdr"
  | "adapted-exposure"
  | "cloud-optics"
  | "cloud-prefix"
  | "transparency-accum"
  | "transparency-reveal"
  | "transparency-near"
  | "transparency-layers"
  | "final-temporal-mask"
  | "final-transparency-mask"
  | "environment-resolved-hdr"
  | "deferred-gbuf"
  | "indirect-diffuse"
  | "indirect-specular"
  | "surface-radiance"
  | "temporal-response"
  | "ao-preview-radiance"
  | "debug-color"
  | "temporal-seed"
  | "temporal-mask"
  | "temporal-identity"
  | "visibility"
  | "depth"
  | "meshlet-work"
  | "shadow-geometry-work"
  | "hzb"
  | "local-light-work"
  | "shadow-demand"
  | "shadow-allocation"
  | "shadow-sampling";

export type FrameProgramStage =
  | "clear-present"
  | "visibility"
  | "precipitation-occlusion"
  | "hzb"
  | "local-light-work"
  | "vsm"
  | "clouds"
  | "surface-gbuffer"
  | "global-illumination"
  | "surface"
  | "temporal-classification"
  | "sssr"
  | "transparency"
  | "environment-resolve"
  | "native-taa"
  | "temporal-bypass"
  | "separate-translucency"
  | "precipitation"
  | "lightning-bolt"
  | "radiometry"
  | "bloom"
  | "debug-view"
  | "present";

/** Finite physical AO profiles; numeric tuning stays in frame bindings. */
export type FrameAoProfile = "off" | AmbientOcclusionMode;
export type FrameVsmProfile = "off" | "vsm-directional-high" | "vsm-directional-bounded" | "shadow-disabled";

export type FrameProductFact = Readonly<{
  product: FrameProduct;
  producer: FrameProgramStage;
  consumers: readonly (FrameProgramStage | "canvas")[];
  domain: "internal-full" | "internal-half" | "output-full" | "output-half" | "gpu-work";
  extent: readonly [number, number] | null;
  format: GPUTextureFormat | "structured-buffer";
  value: string;
  coverage: string;
  invalid: string;
  version: "frame" | "history-role";
}>;

type FrameProgramBase = Readonly<{
  intent: "present";
  viewFamily: "main";
  outputWidth: number;
  outputHeight: number;
  outputFormat: GPUTextureFormat;
  /** One negotiated device epoch; all feature/limit choices are immutable inside it. */
  capabilityProfile: string;
}>;

export type FrameProgramRequest = FrameProgramBase &
  (
    | Readonly<{ kind: "empty" }>
    | Readonly<{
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
        /** True when at least one visible instance uses Card I/M6 Solid Glass Dual-Interface Refraction (`transmission_factor > 0`). */
        hasRefractiveTransmission?: boolean;
        /** True when at least one solid shadow-casting refractive caster can cast visible caustics. */
        hasRefractiveCaustics?: boolean;
        /** True when distant macro-tree Octahedral Impostors are active for this scene. */
        hasImpostors?: boolean;
        /** True when Channel B procedural GPU ground-cover layers are active for this scene. */
        hasGroundCover?: boolean;
        /** True when Card H2 SunShadowPass (0-25 cm groundCoverDepth + CWBVH-8/VSM 2.0 + SIGMA-Pyramid) is active. */
        hasSunShadow?: boolean;
        /** Scheme S GI profile; absent means no `indirect-diffuse` producer. */
        globalIllumination?: GlobalIlluminationProfile;
        reflectionProfile?: SssrProfile;
        reflectionResolution?: ScreenSpaceReflectionResolution;
        reflectionDebugLobe?: 0 | 1;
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
        /** Current bounded off-axis physical source incident publication. */
        fogDirectionalIncident?:boolean;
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
        /** Production scene lighting field mode; false compiles the zero-leak reference graph. */
        sceneLightingField?: boolean;
        capturePhysicalComposite?: boolean;
        /** Optional final debug resolve. `none` keeps the production presentation. */
        debugView?: RenderDebugView;
      }>
  );

export type FrameProgram = Readonly<{
  request: FrameProgramRequest;
  key: string;
  products: readonly FrameProduct[];
  facts: readonly FrameProductFact[];
  stages: readonly FrameProgramStage[];
  bindingRoles: readonly string[];
  directLighting: boolean;
  buildHzb: boolean;
}>;

const PRODUCT_SPEC: Readonly<
  Record<
    FrameProduct,
    Readonly<{
      producer: FrameProgramStage;
      domain: FrameProductFact["domain"];
      format: FrameProductFact["format"];
      value: string;
      coverage: string;
      invalid: string;
      version: FrameProductFact["version"];
    }>
  >
> = Object.freeze({
  swapchain: {
    producer: "present",
    domain: "output-full",
    format: "bgra8unorm",
    value: "display color",
    coverage: "full output",
    invalid: "clear color",
    version: "frame",
  },
  "display-color": {
    producer: "present",
    domain: "output-full",
    format: "bgra8unorm",
    value: "tone-mapped display color",
    coverage: "full output",
    invalid: "clear color",
    version: "frame",
  },
  "adapted-exposure": {
    producer: "radiometry",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "GPU adapted exposure E_t",
    coverage: "one scalar",
    invalid: "bootstrap 1",
    version: "history-role",
  },
  "bloom-hdr": {
    producer: "bloom",
    domain: "output-half",
    format: "rgba16float",
    value: "half-resolution pre-exposed Filament bloom glow",
    coverage: "half output",
    invalid: "zero glow",
    version: "frame",
  },
  "reconstructed-color": {
    producer: "native-taa",
    domain: "output-full",
    format: "rgba16float",
    value: "working-linear pre-exposed",
    coverage: "full output",
    invalid: "history reset",
    version: "history-role",
  },
  "cloud-optics": {
    producer: "clouds",
    domain: "internal-half",
    format: "rgba16float",
    value: "unexposed joint cloud air L and T",
    coverage: "current half grid",
    invalid: "identity",
    version: "frame",
  },
  "cloud-prefix": {
    producer: "clouds",
    domain: "internal-half",
    format: "structured-buffer",
    value: "current complete depth prefix ray pages",
    coverage: "demand rays or complete direct query",
    invalid: "miss",
    version: "frame",
  },
  "transparency-accum": {
    producer: "transparency",
    domain: "internal-full",
    format: "rgba32float",
    value: "weighted pre-exposed premultiplied radiance and coverage sum",
    coverage: "full internal",
    invalid: "zero",
    version: "frame",
  },
  "transparency-reveal": {
    producer: "transparency",
    domain: "internal-full",
    format: "r32float",
    value: "product of one minus fragment alpha",
    coverage: "full internal",
    invalid: "one",
    version: "frame",
  },
  "transparency-near": {
    producer: "transparency",
    domain: "internal-full",
    format: "rgba16float",
    value: "ordered near-layer premultiplied radiance",
    coverage: "full internal",
    invalid: "zero",
    version: "frame",
  },
  "transparency-layers": {
    producer: "transparency",
    domain: "internal-full",
    format: "structured-buffer",
    value: "exact fragment depth/identity/alpha/radiance with bounded arena and explicit pending fallback",
    coverage: "full internal",
    invalid: "pending overflow",
    version: "frame",
  },
  "final-temporal-mask": {
    producer: "environment-resolve",
    domain: "internal-full",
    format: "rgba8unorm",
    value: "final reactive and opaque motion validity under transparency",
    coverage: "full internal",
    invalid: "opaque classification",
    version: "frame",
  },
  "final-transparency-mask": {
    producer: "environment-resolve",
    domain: "internal-full",
    format: "r8unorm",
    value: "mixed receiver transparency and composition uncertainty",
    coverage: "full internal",
    invalid: "zero",
    version: "frame",
  },
  "environment-resolved-hdr": {
    producer: "environment-resolve",
    domain: "internal-full",
    format: "rgba16float",
    value: "working-linear pre-exposed",
    coverage: "full internal including background",
    invalid: "opaque radiance preserved",
    version: "frame",
  },
  "indirect-diffuse": {
    producer: "global-illumination",
    domain: "internal-half",
    format: "rgba16float",
    value: "unexposed linear Rec709 diffuse irradiance over pi with linear view depth",
    coverage: "opaque surface texels; quality profile at full internal extent",
    invalid: "alpha zero: consumer keeps diffuse IBL",
    version: "history-role",
  },
  "deferred-gbuf": {
    producer: "surface-gbuffer",
    domain: "internal-full",
    format: "rgba32uint",
    value: "compact dual-layer deferred G-Buffer",
    coverage: "full internal lit opaque winners",
    invalid: "invalid frame tag",
    version: "frame",
  },
  "indirect-specular": {
    producer: "sssr",
    domain: "internal-half",
    format: "rgba16float",
    value: "single-lobe half-res incident radiance in pre-exposed working color",
    coverage: "half internal",
    invalid: "environment miss",
    version: "history-role",
  },
  "surface-radiance": {
    producer: "surface",
    domain: "internal-full",
    format: "rgba16float",
    value: "working-linear pre-exposed",
    coverage: "full internal",
    invalid: "clear color",
    version: "frame",
  },
  "ao-preview-radiance": {
    producer: "debug-view",
    domain: "internal-full",
    format: "rgba16float",
    value: "linear diagnostic visibility at unit exposure",
    coverage: "full internal",
    invalid: "visibility one",
    version: "frame",
  },
  "debug-color": {
    producer: "debug-view",
    domain: "output-full",
    format: "rgba16float",
    value: "geometry diagnostic resolve",
    coverage: "full output",
    invalid: "black background",
    version: "frame",
  },
  "temporal-response": {
    producer: "surface",
    domain: "internal-full",
    format: "rgba8unorm",
    value: "native reactive, motion validity, coverage, invalid byte",
    coverage: "full internal",
    invalid: "sky rotation validity or invalid byte16",
    version: "frame",
  },
  "temporal-seed": {
    producer: "surface",
    domain: "internal-full",
    format: "rg32uint",
    value: "packed 21-bit signed jittered current-minus-previous UV motion and 22-bit expected previous view depth",
    coverage: "full internal",
    invalid: "zero motion and response validity; retain expected view depth when known",
    version: "frame",
  },
  "temporal-mask": {
    producer: "temporal-classification",
    domain: "internal-full",
    format: "rgba8unorm",
    value: "opaque reactive, motion validity, identity mismatch, local change bits",
    coverage: "full internal",
    invalid: "reactive zero, validity zero, change byte bit16",
    version: "frame",
  },
  "temporal-identity": {
    producer: "surface",
    domain: "internal-full",
    format: "rgba32uint",
    value: "instance slot+1, geometry change signature, material change signature, material slot+1",
    coverage: "full internal",
    invalid: "zero unresolved identity; sky instance marker 0xffffffff",
    version: "history-role",
  },
  "local-light-work": {
    producer: "local-light-work",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "finalized bounded local-light work",
    coverage: "lit surface",
    invalid: "zero lights",
    version: "frame",
  },
  "shadow-sampling": {
    producer: "vsm",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "post-content VSM sampling contract",
    coverage: "complete fine/coarse page domain",
    invalid: "unavailable content is neutral visibility",
    version: "frame",
  },
  "shadow-geometry-work": {
    producer: "visibility",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "independent light-view MeshletWork and instance transforms",
    coverage: "conservative directional clipmap caster volume",
    invalid: "observable overflow; never complete partial caster coverage",
    version: "frame",
  },
  "shadow-demand": {
    producer: "vsm",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "bounded directional VSM receiver demand",
    coverage: "visible opaque receivers",
    invalid: "zero demand header",
    version: "frame",
  },
  "shadow-allocation": {
    producer: "vsm",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "bounded directional VSM page allocation and work records",
    coverage: "requested directional pages",
    invalid: "allocation overflow with coarse fallback",
    version: "frame",
  },
  visibility: {
    producer: "visibility",
    domain: "internal-full",
    format: "rg32uint",
    value: "packed VisibilityKey",
    coverage: "visible geometry",
    invalid: "background sentinel",
    version: "frame",
  },
  depth: {
    producer: "visibility",
    domain: "internal-full",
    format: "depth32float",
    value: "reverse depth",
    coverage: "visible geometry",
    invalid: "depth clear",
    version: "frame",
  },
  "meshlet-work": {
    producer: "visibility",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "bounded GPU MeshletWork",
    coverage: "candidate geometry",
    invalid: "queue count zero",
    version: "frame",
  },
  hzb: {
    producer: "hzb",
    domain: "internal-half",
    format: "rg32float",
    value: "unified min/max reverse depth pyramid",
    coverage: "full internal pyramid",
    invalid: "history invalid",
    version: "history-role",
  },
});

/** Finite semantic input contracts. A new edge must name its domain and value
 * (including exposure convention) before lowering may register GPU work. */
const INPUT_CONTRACTS: Readonly<
  Record<
    FrameProduct,
    Readonly<Partial<Record<FrameProduct, Readonly<Pick<FrameProductFact, "domain" | "value">>>>>
  >
> = {
  "cloud-optics": {
    depth: { domain: "internal-full", value: "reverse depth" },
    "meshlet-work": { domain: "gpu-work", value: "bounded GPU MeshletWork" },
  },
  "cloud-prefix": {},
  "transparency-accum": {
    "meshlet-work": { domain: "gpu-work", value: "bounded GPU MeshletWork" },
    depth: { domain: "internal-full", value: "reverse depth" },
    "local-light-work": { domain: "gpu-work", value: "finalized bounded local-light work" },
    "shadow-sampling": { domain: "gpu-work", value: "post-content VSM sampling contract" },
  },
  "transparency-reveal": {},
  "transparency-near": {},
  "transparency-layers": {},
  "final-temporal-mask": {
    "temporal-mask": {
      domain: "internal-full",
      value: "opaque reactive, motion validity, identity mismatch, local change bits",
    },
    "transparency-reveal": { domain: "internal-full", value: "product of one minus fragment alpha" },
    "cloud-optics": { domain: "internal-half", value: "unexposed joint cloud air L and T" },
  },
  "final-transparency-mask": {
    "transparency-reveal": { domain: "internal-full", value: "product of one minus fragment alpha" },
    "cloud-optics": { domain: "internal-half", value: "unexposed joint cloud air L and T" },
  },
  "deferred-gbuf": {
    visibility: { domain: "internal-full", value: "packed VisibilityKey" },
    "meshlet-work": { domain: "gpu-work", value: "bounded GPU MeshletWork" },
    depth: { domain: "internal-full", value: "reverse depth" },
  },
  "indirect-specular": {
    "deferred-gbuf": { domain: "internal-full", value: "compact dual-layer deferred G-Buffer" },
    depth: { domain: "internal-full", value: "reverse depth" },
    hzb: { domain: "internal-half", value: "unified min/max reverse depth pyramid" },
    "temporal-seed": {
      domain: "internal-full",
      value: "packed 21-bit signed jittered current-minus-previous UV motion and 22-bit expected previous view depth",
    },
    "temporal-identity": {
      domain: "internal-full",
      value: "instance slot+1, geometry change signature, material change signature, material slot+1",
    },
    "indirect-diffuse": {
      domain: "internal-half",
      value: "unexposed linear Rec709 diffuse irradiance over pi with linear view depth",
    },
  },
  swapchain: {
    "display-color": { domain: "output-full", value: "tone-mapped display color" },
  },
  "reconstructed-color": {
    "final-temporal-mask": {
      domain: "internal-full",
      value: "final reactive and opaque motion validity under transparency",
    },
    "final-transparency-mask": {
      domain: "internal-full",
      value: "mixed receiver transparency and composition uncertainty",
    },
    "ao-preview-radiance": {
      domain: "internal-full",
      value: "linear diagnostic visibility at unit exposure",
    },
    "environment-resolved-hdr": { domain: "internal-full", value: "working-linear pre-exposed" },
    "surface-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    depth: { domain: "internal-full", value: "reverse depth" },
    "temporal-seed": {
      domain: "internal-full",
      value: "packed 21-bit signed jittered current-minus-previous UV motion and 22-bit expected previous view depth",
    },
    "temporal-mask": {
      domain: "internal-full",
      value: "opaque reactive, motion validity, identity mismatch, local change bits",
    },
    "temporal-response": {
      domain: "internal-full",
      value: "native reactive, motion validity, coverage, invalid byte",
    },
    "temporal-identity": {
      domain: "internal-full",
      value: "instance slot+1, geometry change signature, material change signature, material slot+1",
    },
  },
  "display-color": {
    "reconstructed-color": { domain: "output-full", value: "working-linear pre-exposed" },
    "bloom-hdr": { domain: "output-half", value: "half-resolution pre-exposed Filament bloom glow" },
    "debug-color": { domain: "output-full", value: "geometry diagnostic resolve" },
    "adapted-exposure": { domain: "gpu-work", value: "GPU adapted exposure E_t" },
  },
  "ao-preview-radiance": {
    depth: { domain: "internal-full", value: "reverse depth" },
  },
  "debug-color": {
    "reconstructed-color": { domain: "output-full", value: "working-linear pre-exposed" },
    "surface-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    "indirect-specular": {
      domain: "internal-half",
      value: "single-lobe half-res incident radiance in pre-exposed working color",
    },
    visibility: { domain: "internal-full", value: "packed VisibilityKey" },
    depth: { domain: "internal-full", value: "reverse depth" },
    "meshlet-work": { domain: "gpu-work", value: "bounded GPU MeshletWork" },
  },
  "bloom-hdr": { "reconstructed-color": { domain: "output-full", value: "working-linear pre-exposed" } },
  "adapted-exposure": {
    "reconstructed-color": { domain: "output-full", value: "working-linear pre-exposed" },
    "environment-resolved-hdr": { domain: "internal-full", value: "working-linear pre-exposed" },
    "surface-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
  },
  "indirect-diffuse": {
    depth: { domain: "internal-full", value: "reverse depth" },
    hzb: { domain: "internal-half", value: "unified min/max reverse depth pyramid" },
    "shadow-sampling": { domain: "gpu-work", value: "post-content VSM sampling contract" },
  },
  "temporal-response": { visibility: { domain: "internal-full", value: "packed VisibilityKey" } },
  "temporal-seed": {
    "meshlet-work": { domain: "gpu-work", value: "bounded GPU MeshletWork" },
    visibility: { domain: "internal-full", value: "packed VisibilityKey" },
    depth: { domain: "internal-full", value: "reverse depth" },
  },
  "temporal-mask": {
    "temporal-response": {
      domain: "internal-full",
      value: "native reactive, motion validity, coverage, invalid byte",
    },
    "temporal-seed": {
      domain: "internal-full",
      value: "packed 21-bit signed jittered current-minus-previous UV motion and 22-bit expected previous view depth",
    },
    "temporal-identity": {
      domain: "internal-full",
      value: "instance slot+1, geometry change signature, material change signature, material slot+1",
    },
  },
  "temporal-identity": {
    visibility: { domain: "internal-full", value: "packed VisibilityKey" },
    "meshlet-work": { domain: "gpu-work", value: "bounded GPU MeshletWork" },
    depth: { domain: "internal-full", value: "reverse depth" },
  },
  "environment-resolved-hdr": {
    "cloud-optics": { domain: "internal-half", value: "unexposed joint cloud air L and T" },
    "cloud-prefix": { domain: "internal-half", value: "current complete depth prefix ray pages" },
    "transparency-accum": {
      domain: "internal-full",
      value: "weighted pre-exposed premultiplied radiance and coverage sum",
    },
    "transparency-reveal": { domain: "internal-full", value: "product of one minus fragment alpha" },
    "transparency-near": { domain: "internal-full", value: "ordered near-layer premultiplied radiance" },
    "transparency-layers": {
      domain: "internal-full",
      value: "exact fragment depth/identity/alpha/radiance with bounded arena and explicit pending fallback",
    },
    "surface-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    depth: { domain: "internal-full", value: "reverse depth" },
  },
  "surface-radiance": {
    "deferred-gbuf": { domain: "internal-full", value: "compact dual-layer deferred G-Buffer" },
    // Native bilaterally upsamples a half-extent D (quality profile: full).
    "indirect-diffuse": {
      domain: "internal-half",
      value: "unexposed linear Rec709 diffuse irradiance over pi with linear view depth",
    },
    "indirect-specular": {
      domain: "internal-half",
      value: "single-lobe half-res incident radiance in pre-exposed working color",
    },
    visibility: { domain: "internal-full", value: "packed VisibilityKey" },
    "meshlet-work": { domain: "gpu-work", value: "bounded GPU MeshletWork" },
    "local-light-work": { domain: "gpu-work", value: "finalized bounded local-light work" },
    hzb: { domain: "internal-half", value: "unified min/max reverse depth pyramid" },
    "shadow-sampling": { domain: "gpu-work", value: "post-content VSM sampling contract" },
    depth: { domain: "internal-full", value: "reverse depth" },
  },
  "shadow-sampling": {
    "shadow-geometry-work": {
      domain: "gpu-work",
      value: "independent light-view MeshletWork and instance transforms",
    },
    "shadow-allocation": {
      domain: "gpu-work",
      value: "bounded directional VSM page allocation and work records",
    },
  },
  "shadow-demand": {},
  "shadow-allocation": {
    "shadow-demand": { domain: "gpu-work", value: "bounded directional VSM receiver demand" },
  },
  "local-light-work": {
    visibility: { domain: "internal-full", value: "packed VisibilityKey" },
    depth: { domain: "internal-full", value: "reverse depth" },
  },
  visibility: {
    "meshlet-work": { domain: "gpu-work", value: "bounded GPU MeshletWork" },
    depth: { domain: "internal-full", value: "reverse depth" },
  },
  hzb: { depth: { domain: "internal-full", value: "reverse depth" } },
  depth: {},
  "meshlet-work": {},
  "shadow-geometry-work": {},
};

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer`);
}

function normalizeRequest(request: FrameProgramRequest): FrameProgramRequest {
  positiveInteger(request.outputWidth, "outputWidth");
  positiveInteger(request.outputHeight, "outputHeight");
  if (
    request.intent !== "present" ||
    request.viewFamily !== "main" ||
    !request.capabilityProfile ||
    !request.outputFormat
  ) {
    throw new Error("Frame Program requires Present, main view, capability profile and output format");
  }
  if (request.kind === "empty") return Object.freeze({ ...request });
  positiveInteger(request.internalWidth, "internalWidth");
  positiveInteger(request.internalHeight, "internalHeight");
  if (
    !Number.isInteger(request.virtualTextureBanks ?? 0) ||
    (request.virtualTextureBanks ?? 0) < 0 ||
    // One page table plus the five formats supported by imageGpuFormat:
    // BC7 sRGB, BC7 linear, BC5, BC4 and exact R8.
    (request.virtualTextureBanks ?? 0) > 6
  ) {
    throw new RangeError("VT requires at most one page table and five format pools");
  }
  if (
    !Number.isSafeInteger(request.virtualBankCount) ||
    request.virtualBankCount < 0 ||
    (!request.virtualGeometry && request.virtualBankCount !== 0)
  ) {
    throw new RangeError("virtualBankCount does not match virtualGeometry");
  }
  const activeSets = [...new Set(request.activeSets)].sort((a, b) => a - b);
  if (activeSets.some((id) => !Number.isInteger(id) || id < 0 || id > 0xffffffff)) {
    throw new RangeError("activeSets contains an invalid resident set");
  }
  if (
    !Number.isInteger(request.textureBankMask ?? 0xffff) ||
    (request.textureBankMask ?? 0xffff) < 1 ||
    ((request.textureBankMask ?? 0xffff) & ~0xffff) !== 0
  ) {
    throw new RangeError("Frame Program texture bank mask is invalid");
  }
  if (!["physical", "authored", "none"].includes(request.environmentSource)) {
    throw new RangeError("Frame Program requires one explicit environment source");
  }
  if (request.environmentSource === "physical" && !request.physicalEnvironment) {
    throw new RangeError("Physical sky requires the atmosphere owner");
  }
  const reflectionProfile = request.reflectionProfile ?? "off";
  if (
    request.reflectionDebugLobe !== undefined &&
    request.reflectionDebugLobe !== 0 &&
    request.reflectionDebugLobe !== 1
  ) {
    throw new RangeError("SSSR debug lobe must be base or coat");
  }
  if (
    reflectionProfile !== "off" &&
    (!isSssrProfile(reflectionProfile) || !request.hasLit || activeSets.length === 0)
  ) {
    throw new RangeError("SSSR requires a lit Native consumer and a supported output profile");
  }
  const aoProfile = request.aoProfile ?? "off";
  if (aoProfile !== "off" && !Object.hasOwn(AO_PROFILES, aoProfile)) {
    throw new RangeError("AO requires a supported manual fixed profile");
  }
  if (aoProfile !== "off" && (!request.hasLit || activeSets.length === 0)) {
    throw new RangeError("XeGTAO requires a lit Surface consumer");
  }
  const shadowProfile = request.shadowProfile ?? "off";
  if (
    shadowProfile !== "off" &&
    shadowProfile !== "vsm-directional-high" &&
    shadowProfile !== "vsm-directional-bounded" &&
    shadowProfile !== "shadow-disabled"
  ) {
    throw new RangeError("Frame Program shadow profile is invalid");
  }
  if (shadowProfile !== "off" && !request.hasLit) {
    throw new RangeError("VSM requires a lit Surface consumer");
  }
  if (
    (shadowProfile === "vsm-directional-high" || shadowProfile === "vsm-directional-bounded") &&
    !request.physicalEnvironment
  ) {
    throw new RangeError("Directional VSM requires a Physical Sun consumer");
  }
  const debugView = request.debugView ?? RenderDebugViewValue.None;
  const hasOit = frameHasOit(request);
  const hasSeparateTranslucency = frameHasSeparateTranslucency(request);
  const hasRefractiveTransmission = frameHasRefractiveTransmission(request);
  const hasRefractiveCaustics = frameHasRefractiveCaustics(request);
  const hasTransparency =
    !!request.hasTransparency || hasOit || hasSeparateTranslucency || hasRefractiveTransmission || hasRefractiveCaustics;
  if (request.bootstrapShading && (request.environmentSource !== "physical" || hasTransparency ||
      request.globalIllumination !== undefined || request.clouds || request.fog ||
      request.precipitationOcclusion || request.precipitation || request.lightningBolt ||
      reflectionProfile !== "off" || aoProfile !== "off" ||
      (shadowProfile !== "off" && shadowProfile !== "shadow-disabled"))) {
    throw new Error("Bootstrap Frame Program requires the opaque clear-sky startup profile");
  }
  if (!isRenderableRenderDebugView(debugView) && debugView !== RenderDebugViewValue.None) {
    throw new RangeError(`Unsupported Frame Program debug view '${debugView}'`);
  }
  return Object.freeze({
    ...request,
    hasTransparency,
    sceneLightingField: request.sceneLightingField ?? captureSceneFieldCandidate(),
    capturePhysicalComposite: captureTapArmed("physical.composite"),
    hasOit,
    hasSeparateTranslucency,
    hasRefractiveTransmission,
    hasRefractiveCaustics,
    activeSets: Object.freeze(activeSets),
    textureBankMask: request.textureBankMask ?? 0xffff,
    reflectionProfile,
    aoProfile,
    shadowProfile,
    fsr3Enabled: request.fsr3Enabled !== false,
    bloomEnabled: request.bloomEnabled !== false,
    lensFlareEnabled: request.lensFlareEnabled === true,
    localExposureEnabled: request.localExposureEnabled === true,
    depthOfFieldEnabled: request.depthOfFieldEnabled === true,
    motionBlurEnabled: request.motionBlurEnabled === true,
    debugView,
  });
}

/** Only pass/resource shape enters the key. Resource identity stays in frame bindings. */
function structuralKey(request: FrameProgramRequest): string {
  const base = `4|${request.kind}|${request.intent}|${request.viewFamily}|${request.outputWidth}|${request.outputHeight}|${request.outputFormat}|${request.capabilityProfile}`;
  if (request.kind === "empty") {
    return base;
  }
  const sets = request.activeSets;
  let setsKey = "";
  for (let i = 0; i < sets.length; i++) {
    if (i > 0) {
      setsKey += ",";
    }
    setsKey += sets[i]!;
  }
  return (
    `${base}|${request.internalWidth}|${request.internalHeight}` +
    `|${request.virtualGeometry ? 1 : 0}|${request.virtualBankCount}|${request.virtualTextureBanks ?? 0}` +
    `|${request.previousHzb ? 1 : 0}|${request.currentHzbLateRecheck ? 1 : 0}|${setsKey}|${request.textureBankMask ?? 0xffff}` +
    `|${request.hasLit ? 1 : 0}|${request.bootstrapShading === true ? 1 : 0}|${(request.hasOpaqueLit ?? request.hasLit) ? 1 : 0}` +
    `|${request.hasTransparency ? 1 : 0}|${frameHasOit(request) ? 1 : 0}|${request.oitArenaBytes??0}|${frameHasSeparateTranslucency(request) ? 1 : 0}|${frameHasRefractiveTransmission(request) ? 1 : 0}|${frameHasRefractiveCaustics(request) ? 1 : 0}` +
    `|${request.hasImpostors ? 1 : 0}|${request.hasGroundCover ? 1 : 0}|${request.hasSunShadow ? 1 : 0}` +
    `|${request.globalIllumination ?? "off"}|${request.reflectionProfile ?? "off"}|${request.reflectionResolution ?? "low-rate"}` +
    `|${request.reflectionProfile === "base" && request.reflectionDebugLobe === 1 ? 1 : 0}` +
    `|${request.aoProfile ?? "off"}|${request.shadowProfile ?? "off"}|${request.localShadows ? 1 : 0}` +
    `|${request.physicalEnvironment ? 1 : 0}|${request.aerialPerspective !== false ? 1 : 0}` +
    `|${request.clouds ? 1 : 0}|${request.fog ? 1 : 0}|${request.fogRgbExtinction?1:0}|${request.fogDirectionalIncident?1:0}` +
    `|${request.precipitationOcclusion ? 1 : 0}|${request.precipitation ? 1 : 0}|${request.lightningBolt ? 1 : 0}` +
    `|${request.environmentSource}|${request.fsr3Enabled !== false ? 1 : 0}|${request.bloomEnabled !== false ? 1 : 0}` +
    `|${request.lensFlareEnabled === true ? 1 : 0}|${request.localExposureEnabled === true ? 1 : 0}` +
    `|${request.depthOfFieldEnabled === true ? 1 : 0}|${request.motionBlurEnabled === true ? 1 : 0}` +
    `|${request.debugView ?? RenderDebugViewValue.None}` +
    (request.sceneLightingField === false ? "|revert.lumen-field" : "") +
    (request.capturePhysicalComposite ? "|physical.composite" : "")
  );
}

function dependencies(product: FrameProduct, request: FrameProgramRequest): readonly FrameProduct[] {
  if (request.kind === "empty") return [];
  switch (product) {
    case "cloud-optics":
      return ["depth", "meshlet-work"];
    case "cloud-prefix":
      return [];
    case "indirect-diffuse":
      return [
        "depth",
        "hzb",
        ...(request.physicalEnvironment &&
        (request.shadowProfile === "vsm-directional-high" || request.shadowProfile === "vsm-directional-bounded")
          ? ["shadow-sampling" as const]
          : []),
      ];
    case "deferred-gbuf":
      return ["visibility", "meshlet-work", "depth"];
    case "indirect-specular":
      return [
        "deferred-gbuf",
        "depth",
        "hzb",
        "temporal-seed",
        "temporal-identity",
        ...(request.globalIllumination !== undefined ? ["indirect-diffuse" as const] : []),
      ];
    case "swapchain":
      return ["display-color"];
    case "display-color": {
      const bloomActive =
        request.bloomEnabled !== false &&
        request.debugView !== RenderDebugViewValue.AmbientOcclusionTemporal;
      return [
        "reconstructed-color",
        ...(bloomActive ? ["bloom-hdr" as const] : []),
        ...(request.debugView !== undefined && request.debugView !== RenderDebugViewValue.None
          ? ["debug-color" as const]
          : []),
        "adapted-exposure",
      ];
    }
    case "bloom-hdr":
      return ["reconstructed-color"];
    case "ao-preview-radiance":
      return ["depth"];
    case "debug-color":
      if (nativeSurfaceDebugMode(request.debugView) !== 0) return ["surface-radiance", "depth"];
      if (request.debugView === RenderDebugViewValue.AmbientOcclusionTemporal) {
        return ["reconstructed-color"];
      }
      return [
        "visibility",
        "depth",
        "meshlet-work",
        ...(frameUsesDeferredGBuffer(request) &&
        isSssrProfile(request.reflectionProfile) &&
        request.debugView?.startsWith("screen-space-reflection-")
          ? ["indirect-specular" as const]
          : []),
      ];
    case "adapted-exposure":
      if (request.debugView === RenderDebugViewValue.AmbientOcclusionTemporal) {
        // Preview is unit-exposure grayscale. Meter the actual scene instead.
        return [
          frameHasOit(request) || request.physicalEnvironment || request.environmentSource !== "none"
            ? "environment-resolved-hdr"
            : "surface-radiance",
        ];
      }
      return ["reconstructed-color"];
    case "reconstructed-color": {
      const hasOit = frameHasOit(request);
      const radiance: FrameProduct =
        request.debugView === RenderDebugViewValue.AmbientOcclusionTemporal
          ? "ao-preview-radiance"
          : hasOit || request.physicalEnvironment || request.environmentSource !== "none"
            ? "environment-resolved-hdr"
            : "surface-radiance";
      const policy = frameTemporalPolicy(request);
      if (policy === "bypass") {
        return [radiance];
      }
      if (frameUsesInlineTemporalClassification(request)) {
        return [
          radiance,
          "depth",
          "temporal-seed",
          "temporal-response",
          "temporal-identity",
        ];
      }
      return [
        radiance,
        "depth",
        "temporal-seed",
        ...(hasOit || request.clouds
          ? ["final-temporal-mask" as const, "final-transparency-mask" as const]
          : ["temporal-mask" as const]),
      ];
    }
    case "transparency-accum":
      return [
        "meshlet-work",
        "depth",
        ...(request.hasLit || request.fog ? ["local-light-work" as const] : []),
        ...(request.physicalEnvironment &&
        (request.shadowProfile === "vsm-directional-high" ||
          request.shadowProfile === "vsm-directional-bounded")
          ? ["shadow-sampling" as const]
          : []),
      ];
    case "transparency-reveal":
    case "transparency-near":
    case "transparency-layers":
      return [];
    case "final-temporal-mask":
      return [
        "temporal-mask",
        ...(frameHasOit(request) ? ["transparency-reveal" as const] : []),
        ...(request.clouds ? ["cloud-optics" as const] : []),
      ];
    case "final-transparency-mask":
      return [
        ...(frameHasOit(request) ? ["transparency-reveal" as const] : []),
        ...(request.clouds ? ["cloud-optics" as const] : []),
      ];
    case "temporal-seed":
      return ["visibility", "meshlet-work", "depth"];
    case "temporal-mask":
      return ["temporal-seed", "temporal-response", "temporal-identity"];
    case "temporal-identity":
      return ["visibility", "meshlet-work", "depth"];
    case "environment-resolved-hdr":
      return [
        "surface-radiance",
        "depth",
        ...(request.clouds ? ["cloud-optics" as const, "cloud-prefix" as const] : []),
        ...(frameHasOit(request)
          ? [
              "transparency-accum" as const,
              "transparency-reveal" as const,
              "transparency-near" as const,
              "transparency-layers" as const,
            ]
          : []),
      ];
    case "temporal-response":
      return ["visibility"];
    case "surface-radiance": {
      const usesDeferred = frameUsesDeferredGBuffer(request);
      return [
        "visibility",
        "meshlet-work",
        "depth",
        ...(usesDeferred ? ["deferred-gbuf" as const] : []),
        ...((request.hasLit && !request.bootstrapShading) || request.fog ? ["local-light-work" as const] : []),
        ...(request.globalIllumination !== undefined ? ["indirect-diffuse" as const] : []),
        ...(usesDeferred && isSssrProfile(request.reflectionProfile) ? ["indirect-specular" as const] : []),
        ...(request.physicalEnvironment &&
        (request.shadowProfile === "vsm-directional-high" ||
          request.shadowProfile === "vsm-directional-bounded")
          ? ["shadow-sampling" as const]
          : []),
        ...(request.aoProfile !== "off" ? ["hzb" as const] : []),
      ];
    }
    case "shadow-demand":
      return [];
    case "shadow-allocation":
      return ["shadow-demand"];
    case "shadow-sampling":
      return ["shadow-allocation", "shadow-geometry-work"];
    case "local-light-work":
      return ["visibility", "depth"];
    case "visibility":
      return ["meshlet-work", "depth"];
    case "hzb":
      return ["depth"];
    case "depth":
    case "meshlet-work":
    case "shadow-geometry-work":
      return [];
  }
}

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
  return (
    request.hasLit &&
    !request.bootstrapShading &&
    (request.hasOpaqueLit ?? request.hasLit) &&
    request.activeSets.length > 0 &&
    nativeSurfaceDebugMode(request.debugView) === 0
  );
}

export function frameHasOit(request: {
  hasTransparency?: boolean;
  hasOit?: boolean;
  hasSeparateTranslucency?: boolean;
  hasRefractiveTransmission?: boolean;
  hasRefractiveCaustics?: boolean;
}): boolean {
  if (request.hasOit !== undefined) return request.hasOit;
  return (
    !!request.hasTransparency &&
    !request.hasSeparateTranslucency &&
    !request.hasRefractiveTransmission &&
    !request.hasRefractiveCaustics
  );
}

export function frameHasSeparateTranslucency(request: {
  hasSeparateTranslucency?: boolean;
}): boolean {
  return request.hasSeparateTranslucency === true;
}

export function frameHasRefractiveTransmission(request: {
  hasRefractiveTransmission?: boolean;
}): boolean {
  return request.hasRefractiveTransmission === true;
}

export function frameHasRefractiveCaustics(request: {
  hasRefractiveTransmission?: boolean;
  hasRefractiveCaustics?: boolean;
}): boolean {
  return request.hasRefractiveCaustics !== undefined
    ? request.hasRefractiveCaustics === true
    : request.hasRefractiveTransmission === true;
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
  hasRefractiveTransmission?: boolean;
  hasRefractiveCaustics?: boolean;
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

function productSpec(product: FrameProduct, request: Extract<FrameProgramRequest, { kind: "scene" }>) {
  const spec = PRODUCT_SPEC[product];
  if (product === "indirect-diffuse" && request.globalIllumination === "quality") {
    return { ...spec, domain: "internal-full" as const };
  }
  if (product !== "reconstructed-color") {
    return spec;
  }
  const policy = frameTemporalPolicy(request);
  const producer: FrameProgramStage =
    policy === "bypass" ? "temporal-bypass" : "native-taa";
  return { ...spec, producer, version: policy === "bypass" ? ("frame" as const) : ("history-role" as const) };
}

function createProgram(request: FrameProgramRequest, key: string): FrameProgram {
  if (request.kind === "empty") {
    const fact: FrameProductFact = Object.freeze({
      ...PRODUCT_SPEC.swapchain,
      product: "swapchain",
      producer: "clear-present",
      consumers: Object.freeze(["canvas"] as const),
      extent: Object.freeze([request.outputWidth, request.outputHeight] as const),
      format: request.outputFormat,
    });
    return Object.freeze({
      request,
      key,
      products: Object.freeze(["swapchain"] as FrameProduct[]),
      facts: Object.freeze([fact]),
      stages: Object.freeze(["clear-present"] as FrameProgramStage[]),
      bindingRoles: Object.freeze(["swapchain"]),
      directLighting: false,
      buildHzb: false,
    });
  }
  const directLighting = (request.hasLit && !request.bootstrapShading) || !!request.fog;
  const usesDeferred = frameUsesDeferredGBuffer(request);
  const buildHzb =
    request.previousHzb ||
    request.currentHzbLateRecheck ||
    request.globalIllumination !== undefined ||
    isSssrProfile(request.reflectionProfile) ||
    request.aoProfile !== "off";
  const visiting = new Set<FrameProduct>();
  const visited = new Set<FrameProduct>();
  const ordered: FrameProduct[] = [];
  const requireProduct = (product: FrameProduct): void => {
    if (visited.has(product)) return;
    if (visiting.has(product)) throw new Error(`Frame Program product dependency cycle at ${product}`);
    if (!PRODUCT_SPEC[product]) throw new Error(`Frame Program has no producer for ${product}`);
    visiting.add(product);
    for (const dependency of dependencies(product, request)) {
      const declared = INPUT_CONTRACTS[product][dependency];
      // D extent follows its profile; bilateral consumers accept both.
      const expected =
        declared !== undefined && dependency === "indirect-diffuse"
          ? { ...declared, domain: productSpec(dependency, request).domain }
          : declared;
      const actual = productSpec(dependency, request);
      if (!expected || !actual) {
        throw new Error(`Frame Program ${product} has undeclared input or producer ${dependency}`);
      }
      if (actual.domain !== expected.domain || actual.value !== expected.value) {
        throw new Error(`Frame Program ${dependency} → ${product} needs an explicit domain/value conversion`);
      }
      requireProduct(dependency);
    }
    visiting.delete(product);
    visited.add(product);
    ordered.push(product);
  };
  requireProduct("swapchain");
  // Native Surface publishes exact identity even when color AA is bypassed.
  requireProduct("temporal-seed");
  requireProduct("temporal-response");
  requireProduct("temporal-identity");
  const policy = frameTemporalPolicy(request);
  const inlineTemporal = frameUsesInlineTemporalClassification(request);
  const temporalDebug =
    request.debugView === RenderDebugViewValue.Velocity ||
    request.debugView === RenderDebugViewValue.HistoryValidity ||
    request.debugView === RenderDebugViewValue.Reactive;
  const needTemporalMask = (policy !== "bypass" && !inlineTemporal) || temporalDebug;
  if (needTemporalMask) {
    requireProduct("temporal-mask");
  }
  if (buildHzb) requireProduct("hzb");
  if (
    request.shadowProfile !== undefined &&
    request.shadowProfile !== "off" &&
    request.shadowProfile !== "shadow-disabled"
  ) {
    requireProduct("shadow-demand");
    requireProduct("shadow-allocation");
    requireProduct("shadow-geometry-work");
  }
  const bloomStageActive =
    request.bloomEnabled !== false &&
    request.debugView !== RenderDebugViewValue.AmbientOcclusionTemporal;
  const hasOit = frameHasOit(request);
  const hasSeparateTranslucency = frameHasSeparateTranslucency(request);
  const stages: FrameProgramStage[] = [
    "visibility",
    ...(request.precipitationOcclusion ? ["precipitation-occlusion" as const] : []),
    ...(buildHzb ? ["hzb" as const] : []),
    ...(directLighting ? ["local-light-work" as const] : []),
    ...((request.shadowProfile !== undefined &&
    request.shadowProfile !== "off" &&
    request.shadowProfile !== "shadow-disabled") ||
    request.localShadows
      ? ["vsm" as const]
      : []),
    ...(request.clouds ? ["clouds" as const] : []),
    ...(usesDeferred ? ["surface-gbuffer" as const] : []),
    ...(request.globalIllumination !== undefined ? ["global-illumination" as const] : []),
    ...(usesDeferred && isSssrProfile(request.reflectionProfile) ? ["sssr" as const] : []),
    "surface",
    ...(needTemporalMask ? ["temporal-classification" as const] : []),
    ...(hasOit ? ["transparency" as const] : []),
    ...(hasOit || request.physicalEnvironment || request.environmentSource !== "none"
      ? ["environment-resolve" as const]
      : []),
    policy === "bypass" ? "temporal-bypass" : "native-taa",
    ...(hasSeparateTranslucency && request.debugView !== RenderDebugViewValue.AmbientOcclusionTemporal
      ? ["separate-translucency" as const]
      : []),
    ...(request.precipitation && request.debugView !== RenderDebugViewValue.AmbientOcclusionTemporal
      ? ["precipitation" as const]
      : []),
    ...(request.lightningBolt && request.debugView !== RenderDebugViewValue.AmbientOcclusionTemporal
      ? ["lightning-bolt" as const]
      : []),
    "radiometry",
    ...(bloomStageActive ? ["bloom" as const] : []),
    ...(request.debugView !== undefined && request.debugView !== RenderDebugViewValue.None
      ? ["debug-view" as const]
      : []),
    "present",
  ];
  const facts = ordered.map((product): FrameProductFact => {
    const spec = productSpec(product, request);
    if (!stages.includes(spec.producer))
      throw new Error(`Frame Program lacks producer ${spec.producer} for ${product}`);
    const consumers: (FrameProgramStage | "canvas")[] = ordered
      .filter((candidate) => dependencies(candidate, request).includes(product))
      .map((candidate) => productSpec(candidate, request).producer);
    if (product === "swapchain") consumers.push("canvas");
    if (product === "hzb") {
      if (request.previousHzb || request.currentHzbLateRecheck) consumers.push("visibility");
    }
    const extent: readonly [number, number] | null =
      spec.domain === "gpu-work"
        ? null
        : spec.domain === "output-full"
          ? [request.outputWidth, request.outputHeight]
          : spec.domain === "output-half"
            ? [Math.max(1, request.outputWidth >>> 1), Math.max(1, request.outputHeight >>> 1)]
            : spec.domain === "internal-half"
              ? [Math.max(1, request.internalWidth >>> 1), Math.max(1, request.internalHeight >>> 1)]
              : [request.internalWidth, request.internalHeight];
    return Object.freeze({
      ...spec,
      product,
      consumers: Object.freeze([...new Set(consumers)]),
      extent: extent === null ? null : Object.freeze(extent),
      format: product === "swapchain" ? request.outputFormat : spec.format,
    });
  });
  return Object.freeze({
    request,
    key,
    products: Object.freeze(ordered),
    facts: Object.freeze(facts),
    stages: Object.freeze(stages),
    bindingRoles: Object.freeze([
      "job",
      "camera",
      "view",
      ...(directLighting ? ["local-light-work"] : []),
      "depth",
      "swapchain",
      ...(policy !== "bypass" ? ["native-taa-history", "native-taa-constants"] : []),
      "temporal-seed-history",
      ...(isSssrProfile(request.reflectionProfile) ? ["sssr-owner-history", "sssr-settings"] : []),
      ...(buildHzb ? ["hzb"] : []),
      ...(request.shadowProfile !== undefined &&
      request.shadowProfile !== "off" &&
      request.shadowProfile !== "shadow-disabled"
        ? ["vsm"]
        : []),
      ...(hasOit || request.physicalEnvironment || request.environmentSource !== "none"
        ? ["environment"]
        : []),
    ]),
    directLighting,
    buildHzb,
  });
}

export type FrameProgramPipelineDemand = Readonly<{
  readonly globalIllumination: boolean;
  readonly reflections: boolean;
  readonly sunShadow: boolean;
  readonly localVsm: boolean;
  readonly localLightWork: boolean;
  readonly froxelFog: boolean;
  readonly clouds: boolean;
  readonly oit: boolean;
  readonly separateTranslucency: boolean;
  readonly refractiveTransmission: boolean;
  readonly refractiveCaustics: boolean;
  readonly bloom: boolean;
  readonly lensFlare: boolean;
  readonly localExposure: boolean;
  readonly depthOfField: boolean;
  readonly motionBlur: boolean;
  readonly temporal: boolean;
}>;

/** Derives the exact set of pipeline owners actually consumed by a compiled `FrameProgram` (R1.02). */
export function deriveFrameProgramPipelineDemand(program: FrameProgram): FrameProgramPipelineDemand {
  if (program.request.kind === "empty") {
    return Object.freeze({
      globalIllumination: false,
      reflections: false,
      sunShadow: false,
      localVsm: false,
      localLightWork: false,
      froxelFog: false,
      clouds: false,
      oit: false,
      separateTranslucency: false,
      refractiveTransmission: false,
      refractiveCaustics: false,
      bloom: false,
      lensFlare: false,
      localExposure: false,
      depthOfField: false,
      motionBlur: false,
      temporal: false,
    });
  }
  const r = program.request;
  const stageSet = new Set(program.stages);
  const bloom = stageSet.has("bloom");
  return Object.freeze({
    globalIllumination: stageSet.has("global-illumination"),
    reflections: stageSet.has("sssr"),
    sunShadow: Boolean(r.hasSunShadow),
    localVsm: Boolean(r.localShadows),
    localLightWork: stageSet.has("local-light-work"),
    froxelFog: Boolean(r.physicalEnvironment && r.fog),
    clouds: stageSet.has("clouds"),
    oit: stageSet.has("transparency"),
    separateTranslucency: stageSet.has("separate-translucency"),
    refractiveTransmission: Boolean(r.hasRefractiveTransmission),
    refractiveCaustics: Boolean(r.hasRefractiveCaustics),
    bloom,
    lensFlare: bloom && Boolean(r.lensFlareEnabled),
    localExposure: Boolean(r.localExposureEnabled),
    depthOfField: Boolean(r.depthOfFieldEnabled),
    motionBlur: Boolean(r.motionBlurEnabled),
    temporal: stageSet.has("native-taa"),
  });
}

export function buildFrameProgram(request: FrameProgramRequest): FrameProgram {
  const normalized = normalizeRequest(request);
  return createProgram(normalized, structuralKey(normalized));
}

/** Small device-local LRU: demand closure and fact construction only run on a shape miss. */
export class FrameProgramCache {
  private readonly entries = new Map<string, FrameProgram>();

  constructor(private readonly capacity = 8) {
    positiveInteger(capacity, "Frame Program cache capacity");
  }

  getOrCreate(request: FrameProgramRequest): FrameProgram {
    const normalized = normalizeRequest(request);
    const key = structuralKey(normalized);
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached;
    }
    const program = createProgram(normalized, key);
    this.entries.set(key, program);
    if (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
    return program;
  }

  clear(): void {
    this.entries.clear();
  }
}

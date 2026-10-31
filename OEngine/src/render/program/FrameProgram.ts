import { isSssrProfile, type SssrProfile } from "../reflections/SssrAbi.js";
/** The finite set of products with real Module A producers and consumers. */
import type { RenderDebugView } from "../../debug/RenderDebugView.js";
import {
  isRenderableRenderDebugView,
  RenderDebugView as RenderDebugViewValue
} from "../../debug/RenderDebugView.js";

export type FrameProduct =
  | "swapchain"
  | "display-color"
  | "reconstructed-color"
  | "bloom-hdr"
  | "adapted-exposure"
  | "aerial-radiance"
  | "sky-radiance"
  | "authored-sky-radiance"
  | "reflection-surface"
  | "reflection-depth"
  | "indirect-diffuse"
  | "indirect-diffuse-residual"
  | "gi-source-requests"
  | "gi-source-preparation"
  | "indirect-specular"
  | "opaque-reflected-radiance"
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
  | "indirect-visibility"
  | "shadow-demand"
  | "shadow-allocation"
  | "shadow-sampling";

export type FrameProgramStage =
  | "clear-present"
  | "visibility"
  | "hzb"
  | "local-light-work"
  | "xe-gtao"
  | "vsm"
  | "surface-cache-gi"
  | "surface-cache-gi-gather"
  | "sssr"
  | "surface"
  | "physical-sky"
  | "authored-background"
  | "aerial"
  | "temporal-classification"
  | "fsr3"
  | "temporal-bypass"
  | "radiometry"
  | "bloom"
  | "debug-view"
  | "present";

/** Finite physical AO profiles; numeric tuning stays in frame bindings. */
export type FrameAoProfile = "off" | "directional-medium" | "directional-high" | "directional-ultra";
export type FrameVsmProfile = "off" | "vsm-directional-high" | "vsm-directional-bounded" | "shadow-disabled";

export type FrameProductFact = Readonly<{
  product: FrameProduct;
  producer: FrameProgramStage;
  consumers: readonly (FrameProgramStage | "canvas")[];
  domain: "internal-full" | "internal-half" | "output-full" | "gpu-work";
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
        surfaceCacheGi?: boolean;
        surfaceCacheGiGather?: boolean;
        reflectionProfile?: SssrProfile;
        reflectionDebugLobe?: 0 | 1;
        aoProfile?: FrameAoProfile;
        aoDenoisePasses?: 0 | 1 | 2 | 3;
        shadowProfile?: FrameVsmProfile;
        physicalEnvironment: boolean;
        authoredEnvironment?: boolean;
        /** Perf-host diagnostic: keep the semantic reconstruction edge but bypass FSR3 passes. */
        fsr3Enabled?: boolean;
        /** Perf-host diagnostic: keep the semantic bloom edge but bypass Bloom passes. */
        bloomEnabled?: boolean;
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
    version: "frame"
  },
  "display-color": {
    producer: "present",
    domain: "output-full",
    format: "bgra8unorm",
    value: "tone-mapped display color",
    coverage: "full output",
    invalid: "clear color",
    version: "frame"
  },
  "adapted-exposure": {
    producer: "radiometry",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "GPU adapted exposure E_t",
    coverage: "one scalar",
    invalid: "bootstrap 1",
    version: "history-role"
  },
  "bloom-hdr": {
    producer: "bloom",
    domain: "output-full",
    format: "rgba16float",
    value: "scene HDR plus Filament-profile bloom",
    coverage: "full output",
    invalid: "scene HDR",
    version: "frame"
  },
  "reconstructed-color": {
    producer: "fsr3",
    domain: "output-full",
    format: "rgba16float",
    value: "working-linear pre-exposed",
    coverage: "full output",
    invalid: "history reset",
    version: "history-role"
  },
  "aerial-radiance": {
    producer: "aerial",
    domain: "internal-full",
    format: "rgba16float",
    value: "working-linear pre-exposed",
    coverage: "full internal",
    invalid: "surface fallback",
    version: "frame"
  },
  "sky-radiance": {
    producer: "physical-sky",
    domain: "internal-full",
    format: "rgba16float",
    value: "working-linear pre-exposed",
    coverage: "background plus surface",
    invalid: "surface fallback",
    version: "frame"
  },
  "authored-sky-radiance": {
    producer: "authored-background",
    domain: "internal-full",
    format: "rgba16float",
    value: "working-linear pre-exposed",
    coverage: "full internal background plus surface",
    invalid: "surface radiance preserved",
    version: "frame"
  },
  "indirect-diffuse": {
    producer: "surface-cache-gi",
    domain: "internal-half",
    format: "structured-buffer",
    value: "64B world-only directional irradiance, guide and exact immutable receiver reference",
    coverage: "full ceil half internal",
    invalid: "zero valid flags; confidence is not availability",
    version: "history-role"
  },
  "indirect-diffuse-residual": {
    producer: "surface-cache-gi-gather",
    domain: "internal-half",
    format: "structured-buffer",
    value: "next-frame signed diffuse residual, probe guide and variance",
    coverage: "bounded screen probes over full ceil half internal",
    invalid: "zero correction; world-only remains valid",
    version: "history-role"
  },
  "gi-source-requests": {
    producer: "surface-cache-gi",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "exact anchor requests and validated direction mapping",
    coverage: "GPU deduplicated requested sources",
    invalid: "no source request",
    version: "frame"
  },
  "gi-source-preparation": {
    producer: "surface",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "Native diffuse preparation and qualified solar visibility",
    coverage: "requested exact source pixels",
    invalid: "unproduced source",
    version: "frame"
  },
  "reflection-surface": {
    producer: "surface",
    domain: "internal-full",
    format: "structured-buffer",
    value: "packed Native base/coat receiver and baseline",
    coverage: "full internal",
    invalid: "zero invalid record",
    version: "frame"
  },
  "reflection-depth": {
    producer: "sssr",
    domain: "internal-full",
    format: "r32float",
    value: "full precision nearest reverse depth pyramid",
    coverage: "all depth mips",
    invalid: "zero reverse depth",
    version: "frame"
  },
  "indirect-specular": {
    producer: "sssr",
    domain: "internal-full",
    format: "rgba16float",
    value: "two lobe incident radiance in pre-exposed working color",
    coverage: "full internal",
    invalid: "environment miss",
    version: "history-role"
  },
  "opaque-reflected-radiance": {
    producer: "sssr",
    domain: "internal-full",
    format: "rgba16float",
    value: "working-linear pre-exposed",
    coverage: "full internal",
    invalid: "Native baseline",
    version: "frame"
  },
  "surface-radiance": {
    producer: "surface",
    domain: "internal-full",
    format: "rgba16float",
    value: "working-linear pre-exposed",
    coverage: "full internal",
    invalid: "clear color",
    version: "frame"
  },
  "ao-preview-radiance": {
    producer: "debug-view",
    domain: "internal-full",
    format: "rgba16float",
    value: "linear diagnostic visibility at unit exposure",
    coverage: "full internal",
    invalid: "visibility one",
    version: "frame"
  },
  "debug-color": {
    producer: "debug-view",
    domain: "output-full",
    format: "rgba16float",
    value: "geometry diagnostic resolve",
    coverage: "full output",
    invalid: "black background",
    version: "frame"
  },
  "temporal-response": {
    producer: "surface",
    domain: "internal-full",
    format: "rgba8unorm",
    value: "native reactive, motion validity, coverage, invalid byte",
    coverage: "full internal",
    invalid: "sky rotation validity or invalid byte16",
    version: "frame"
  },
  "temporal-seed": {
    producer: "surface",
    domain: "internal-full",
    format: "rgba32float",
    value: "jittered current-minus-previous UV, expected previous and current positive view depth",
    coverage: "full internal",
    invalid: "zero motion and response validity; retain view depths when known",
    version: "frame"
  },
  "temporal-mask": {
    producer: "temporal-classification",
    domain: "internal-full",
    format: "rgba8unorm",
    value: "opaque reactive, motion validity, identity mismatch, local change bits",
    coverage: "full internal",
    invalid: "reactive zero, validity zero, change byte bit16",
    version: "frame"
  },
  "temporal-identity": {
    producer: "surface",
    domain: "internal-full",
    format: "rgba32uint",
    value: "instance slot+1, geometry change signature, material change signature, material slot+1",
    coverage: "full internal",
    invalid: "zero unresolved identity; sky instance marker 0xffffffff",
    version: "history-role"
  },
  "local-light-work": {
    producer: "local-light-work",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "finalized bounded local-light work",
    coverage: "lit surface",
    invalid: "zero lights",
    version: "frame"
  },
  "indirect-visibility": {
    producer: "xe-gtao",
    domain: "internal-full",
    format: "r32uint",
    value: "packed view-space bent normal RGB8 + unexposed visibility A8",
    coverage: "visible opaque surface",
    invalid: "visibility one",
    version: "frame"
  },
  "shadow-sampling": {
    producer: "vsm",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "post-content VSM sampling contract",
    coverage: "complete fine/coarse page domain",
    invalid: "unavailable content is neutral visibility",
    version: "frame"
  },
  "shadow-geometry-work": {
    producer: "visibility",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "independent light-view MeshletWork and instance transforms",
    coverage: "conservative directional clipmap caster volume",
    invalid: "observable overflow; never complete partial caster coverage",
    version: "frame"
  },
  "shadow-demand": {
    producer: "vsm",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "bounded directional VSM receiver demand",
    coverage: "visible opaque receivers",
    invalid: "zero demand header",
    version: "frame"
  },
  "shadow-allocation": {
    producer: "vsm",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "bounded directional VSM page allocation and work records",
    coverage: "requested directional pages",
    invalid: "allocation overflow with coarse fallback",
    version: "frame"
  },
  visibility: {
    producer: "visibility",
    domain: "internal-full",
    format: "r32uint",
    value: "packed VisibilityKey",
    coverage: "visible geometry",
    invalid: "background sentinel",
    version: "frame"
  },
  depth: {
    producer: "visibility",
    domain: "internal-full",
    format: "depth32float",
    value: "reverse depth",
    coverage: "visible geometry",
    invalid: "depth clear",
    version: "frame"
  },
  "meshlet-work": {
    producer: "visibility",
    domain: "gpu-work",
    format: "structured-buffer",
    value: "bounded GPU MeshletWork",
    coverage: "candidate geometry",
    invalid: "queue count zero",
    version: "frame"
  },
  hzb: {
    producer: "hzb",
    domain: "internal-half",
    format: "rg16float",
    value: "hierarchical depth range",
    coverage: "full internal pyramid",
    invalid: "history invalid",
    version: "history-role"
  }
});

/** Finite semantic input contracts. A new edge must name its domain and value
 * (including exposure convention) before lowering may register GPU work. */
const INPUT_CONTRACTS: Readonly<
  Record<
    FrameProduct,
    Readonly<Partial<Record<FrameProduct, Readonly<Pick<FrameProductFact, "domain" | "value">>>>>
  >
> = {
  "reflection-surface": {
    "surface-radiance": { domain: "internal-full", value: "working-linear pre-exposed" }
  },
  "reflection-depth": { depth: { domain: "internal-full", value: "reverse depth" } },
  "indirect-specular": {
    "reflection-surface": { domain: "internal-full", value: "packed Native base/coat receiver and baseline" },
    "reflection-depth": { domain: "internal-full", value: "full precision nearest reverse depth pyramid" },
    "surface-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    "temporal-seed": {
      domain: "internal-full",
      value: "jittered current-minus-previous UV, expected previous and current positive view depth"
    },
    "temporal-response": {
      domain: "internal-full",
      value: "native reactive, motion validity, coverage, invalid byte"
    },
    "temporal-identity": {
      domain: "internal-full",
      value: "instance slot+1, geometry change signature, material change signature, material slot+1"
    }
  },
  "opaque-reflected-radiance": {
    "indirect-specular": {
      domain: "internal-full",
      value: "two lobe incident radiance in pre-exposed working color"
    },
    "surface-radiance": { domain: "internal-full", value: "working-linear pre-exposed" }
  },
  swapchain: {
    "display-color": { domain: "output-full", value: "tone-mapped display color" }
  },
  "reconstructed-color": {
    "ao-preview-radiance": {
      domain: "internal-full",
      value: "linear diagnostic visibility at unit exposure"
    },
    "authored-sky-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    "opaque-reflected-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    "aerial-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    "surface-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    depth: { domain: "internal-full", value: "reverse depth" },
    "temporal-seed": {
      domain: "internal-full",
      value: "jittered current-minus-previous UV, expected previous and current positive view depth"
    },
    "temporal-mask": {
      domain: "internal-full",
      value: "opaque reactive, motion validity, identity mismatch, local change bits"
    },
    "temporal-response": {
      domain: "internal-full",
      value: "native reactive, motion validity, coverage, invalid byte"
    },
    "temporal-identity": {
      domain: "internal-full",
      value: "instance slot+1, geometry change signature, material change signature, material slot+1"
    }
  },
  "display-color": {
    "bloom-hdr": { domain: "output-full", value: "scene HDR plus Filament-profile bloom" },
    "debug-color": { domain: "output-full", value: "geometry diagnostic resolve" },
    "adapted-exposure": { domain: "gpu-work", value: "GPU adapted exposure E_t" }
  },
  "ao-preview-radiance": {
    depth: { domain: "internal-full", value: "reverse depth" },
    "indirect-visibility": { domain: "internal-full", value: "packed view-space bent normal RGB8 + unexposed visibility A8" }
  },
  "debug-color": {
    "reconstructed-color": { domain: "output-full", value: "working-linear pre-exposed" },
    "indirect-specular": {
      domain: "internal-full",
      value: "two lobe incident radiance in pre-exposed working color"
    },
    visibility: { domain: "internal-full", value: "packed VisibilityKey" },
    depth: { domain: "internal-full", value: "reverse depth" },
    "meshlet-work": { domain: "gpu-work", value: "bounded GPU MeshletWork" },
    "indirect-visibility": { domain: "internal-full", value: "packed view-space bent normal RGB8 + unexposed visibility A8" }
  },
  "bloom-hdr": { "reconstructed-color": { domain: "output-full", value: "working-linear pre-exposed" } },
  "adapted-exposure": {
    "reconstructed-color": { domain: "output-full", value: "working-linear pre-exposed" },
    "authored-sky-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    "opaque-reflected-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    "aerial-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    "surface-radiance": { domain: "internal-full", value: "working-linear pre-exposed" }
  },
  "indirect-diffuse": {
    visibility: { domain: "internal-full", value: "packed VisibilityKey" },
    "meshlet-work": { domain: "gpu-work", value: "bounded GPU MeshletWork" },
    depth: { domain: "internal-full", value: "reverse depth" }
  },
  "indirect-diffuse-residual": {
    "gi-source-preparation": {
      domain: "gpu-work",
      value: "Native diffuse preparation and qualified solar visibility"
    },
    "indirect-diffuse": {
      domain: "internal-half",
      value: "64B world-only directional irradiance, guide and exact immutable receiver reference"
    }
  },
  "gi-source-requests": {
    "indirect-diffuse": {
      domain: "internal-half",
      value: "64B world-only directional irradiance, guide and exact immutable receiver reference"
    }
  },
  "gi-source-preparation": {
    "gi-source-requests": {
      domain: "gpu-work",
      value: "exact anchor requests and validated direction mapping"
    }
  },
  "temporal-response": { visibility: { domain: "internal-full", value: "packed VisibilityKey" } },
  "temporal-seed": {
    "meshlet-work": { domain: "gpu-work", value: "bounded GPU MeshletWork" },
    visibility: { domain: "internal-full", value: "packed VisibilityKey" },
    depth: { domain: "internal-full", value: "reverse depth" }
  },
  "temporal-mask": {
    "temporal-response": {
      domain: "internal-full",
      value: "native reactive, motion validity, coverage, invalid byte"
    },
    "temporal-seed": {
      domain: "internal-full",
      value: "jittered current-minus-previous UV, expected previous and current positive view depth"
    },
    "temporal-identity": {
      domain: "internal-full",
      value: "instance slot+1, geometry change signature, material change signature, material slot+1"
    }
  },
  "temporal-identity": {
    visibility: { domain: "internal-full", value: "packed VisibilityKey" },
    "meshlet-work": { domain: "gpu-work", value: "bounded GPU MeshletWork" },
    depth: { domain: "internal-full", value: "reverse depth" }
  },
  "aerial-radiance": {
    "sky-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    depth: { domain: "internal-full", value: "reverse depth" }
  },
  "sky-radiance": {
    "opaque-reflected-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    "surface-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    depth: { domain: "internal-full", value: "reverse depth" }
  },
  "authored-sky-radiance": {
    "surface-radiance": { domain: "internal-full", value: "working-linear pre-exposed" },
    depth: { domain: "internal-full", value: "reverse depth" }
  },
  "surface-radiance": {
    "indirect-diffuse": {
      domain: "internal-half",
      value: "64B world-only directional irradiance, guide and exact immutable receiver reference"
    },
    "gi-source-requests": {
      domain: "gpu-work",
      value: "exact anchor requests and validated direction mapping"
    },
    visibility: { domain: "internal-full", value: "packed VisibilityKey" },
    "meshlet-work": { domain: "gpu-work", value: "bounded GPU MeshletWork" },
    "local-light-work": { domain: "gpu-work", value: "finalized bounded local-light work" },
    "indirect-visibility": { domain: "internal-full", value: "packed view-space bent normal RGB8 + unexposed visibility A8" },
    "shadow-sampling": { domain: "gpu-work", value: "post-content VSM sampling contract" },
    depth: { domain: "internal-full", value: "reverse depth" }
  },
  "indirect-visibility": {
    visibility: { domain: "internal-full", value: "packed VisibilityKey" },
    depth: { domain: "internal-full", value: "reverse depth" }
  },
  "shadow-sampling": {
    "shadow-geometry-work": {
      domain: "gpu-work",
      value: "independent light-view MeshletWork and instance transforms"
    },
    "shadow-allocation": {
      domain: "gpu-work",
      value: "bounded directional VSM page allocation and work records"
    }
  },
  "shadow-demand": {},
  "shadow-allocation": {
    "shadow-demand": { domain: "gpu-work", value: "bounded directional VSM receiver demand" }
  },
  "local-light-work": {
    visibility: { domain: "internal-full", value: "packed VisibilityKey" },
    depth: { domain: "internal-full", value: "reverse depth" }
  },
  visibility: {
    "meshlet-work": { domain: "gpu-work", value: "bounded GPU MeshletWork" },
    depth: { domain: "internal-full", value: "reverse depth" }
  },
  hzb: { depth: { domain: "internal-full", value: "reverse depth" } },
  depth: {},
  "meshlet-work": {},
  "shadow-geometry-work": {}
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
    (request.virtualTextureBanks ?? 0) > 4
  ) {
    throw new RangeError("VT requires at most one page table and three format pools");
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
  const reflectionProfile = request.reflectionProfile ?? "off";
  if (request.reflectionDebugLobe !== undefined && request.reflectionDebugLobe !== 0 && request.reflectionDebugLobe !== 1) {
    throw new RangeError("SSSR debug lobe must be base or coat");
  }
  if (
    reflectionProfile !== "off" &&
    (!isSssrProfile(reflectionProfile) || !request.hasLit || activeSets.length === 0)
  ) {
    throw new RangeError("SSSR requires a lit Native consumer and a supported output profile");
  }
  const aoProfile = request.aoProfile ?? "off";
  if (aoProfile !== "off" && aoProfile !== "directional-medium" && aoProfile !== "directional-high" && aoProfile !== "directional-ultra") {
    throw new RangeError("Frame Program AO profile is invalid");
  }
  if (aoProfile !== "off" && (!request.hasLit || activeSets.length === 0)) {
    throw new RangeError("XeGTAO requires a lit Surface consumer");
  }
  const aoDenoisePasses = request.aoDenoisePasses ?? 1;
  if (!Number.isInteger(aoDenoisePasses) || aoDenoisePasses < 0 || aoDenoisePasses > 3) {
    throw new RangeError("Frame Program AO denoise count is invalid");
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
  if (!isRenderableRenderDebugView(debugView) && debugView !== RenderDebugViewValue.None) {
    throw new RangeError(`Unsupported Frame Program debug view '${debugView}'`);
  }
  return Object.freeze({
    ...request,
    activeSets: Object.freeze(activeSets),
    textureBankMask: request.textureBankMask ?? 0xffff,
    reflectionProfile,
    aoProfile,
    aoDenoisePasses: aoProfile === "off" ? 0 : aoDenoisePasses,
    shadowProfile,
    fsr3Enabled: request.fsr3Enabled !== false,
    bloomEnabled: request.bloomEnabled !== false,
    debugView
  });
}

/** Only pass/resource shape enters the key. Resource identity stays in frame bindings. */
function structuralKey(request: FrameProgramRequest): string {
  const base = [
    4,
    request.kind,
    request.intent,
    request.viewFamily,
    request.outputWidth,
    request.outputHeight,
    request.outputFormat,
    request.capabilityProfile
  ];
  if (request.kind === "empty") return JSON.stringify(base);
  return JSON.stringify([
    ...base,
    request.internalWidth,
    request.internalHeight,
    request.virtualGeometry,
    request.virtualBankCount,
    request.virtualTextureBanks ?? 0,
    request.previousHzb,
    request.currentHzbLateRecheck,
    request.activeSets,
    request.textureBankMask ?? 0xffff,
    request.hasLit,
    request.surfaceCacheGi === true,
    request.surfaceCacheGiGather === true,
    request.reflectionProfile ?? "off",
    request.reflectionProfile === "base" && request.reflectionDebugLobe === 1,
    request.aoProfile ?? "off",
    request.aoDenoisePasses ?? 0,
    request.shadowProfile ?? "off",
    request.physicalEnvironment,
    request.authoredEnvironment === true,
    request.fsr3Enabled !== false,
    request.bloomEnabled !== false,
    request.debugView ?? RenderDebugViewValue.None
  ]);
}

function dependencies(product: FrameProduct, request: FrameProgramRequest): readonly FrameProduct[] {
  if (request.kind === "empty") return [];
  switch (product) {
    case "indirect-diffuse-residual":
      return ["gi-source-preparation", "indirect-diffuse"];
    case "gi-source-preparation":
      return ["gi-source-requests"];
    case "gi-source-requests":
      return ["indirect-diffuse"];
    case "indirect-diffuse":
      return ["visibility", "meshlet-work", "depth"];
    case "reflection-surface":
      return ["surface-radiance"];
    case "reflection-depth":
      return ["depth"];
    case "indirect-specular":
      return [
        "reflection-surface",
        "reflection-depth",
        "surface-radiance",
        "temporal-seed",
        "temporal-response",
        "temporal-identity"
      ];
    case "opaque-reflected-radiance":
      return ["indirect-specular", "surface-radiance"];
    case "swapchain":
      return ["display-color"];
    case "display-color":
      return request.debugView !== undefined && request.debugView !== RenderDebugViewValue.None
        ? ["debug-color", "bloom-hdr", "adapted-exposure"]
        : ["bloom-hdr", "adapted-exposure"];
    case "bloom-hdr":
      return ["reconstructed-color"];
    case "ao-preview-radiance":
      return ["depth", ...(request.aoProfile !== "off" ? ["indirect-visibility" as const] : [])];
    case "debug-color":
      if (request.debugView === RenderDebugViewValue.AmbientOcclusionTemporal) {
        return ["reconstructed-color"];
      }
      return [
        "visibility",
        "depth",
        "meshlet-work",
        ...(request.debugView === RenderDebugViewValue.AmbientOcclusion && request.aoProfile !== "off"
          ? ["indirect-visibility" as const]
          : []),
        ...(isSssrProfile(request.reflectionProfile) &&
        request.debugView?.startsWith("screen-space-reflection-")
          ? ["indirect-specular" as const]
          : [])
      ];
    case "adapted-exposure":
      if (request.debugView === RenderDebugViewValue.AmbientOcclusionTemporal) {
        // Preview is unit-exposure grayscale. Meter the actual scene instead.
        return [
          request.physicalEnvironment
            ? "aerial-radiance"
            : request.authoredEnvironment
              ? "authored-sky-radiance"
              : isSssrProfile(request.reflectionProfile)
                ? "opaque-reflected-radiance"
                : "surface-radiance"
        ];
      }
      return ["reconstructed-color"];
    case "reconstructed-color": {
      const radiance: FrameProduct =
        request.debugView === RenderDebugViewValue.AmbientOcclusionTemporal
          ? "ao-preview-radiance"
          : request.physicalEnvironment
            ? "aerial-radiance"
            : request.authoredEnvironment
              ? "authored-sky-radiance"
              : isSssrProfile(request.reflectionProfile)
                ? "opaque-reflected-radiance"
                : "surface-radiance";
      const policy = frameTemporalPolicy(request);
      if (policy === "bypass") {
        return [radiance];
      }
      return [radiance, "depth", "temporal-seed", "temporal-mask"];
    }
    case "temporal-seed":
      return ["visibility", "meshlet-work", "depth"];
    case "temporal-mask":
      return ["temporal-seed", "temporal-response", "temporal-identity"];
    case "temporal-identity":
      return ["visibility", "meshlet-work", "depth"];
    case "aerial-radiance":
      return ["sky-radiance", "depth"];
    case "sky-radiance":
      return [
        isSssrProfile(request.reflectionProfile) ? "opaque-reflected-radiance" : "surface-radiance",
        "depth"
      ];
    case "authored-sky-radiance":
      return ["surface-radiance", "depth"];
    case "temporal-response":
      return ["visibility"];
    case "surface-radiance":
      return [
        "visibility",
        "meshlet-work",
        "depth",
        ...(request.hasLit ? ["local-light-work" as const] : []),
        ...(request.surfaceCacheGi ? ["indirect-diffuse" as const] : []),
        ...(request.surfaceCacheGiGather ? ["gi-source-requests" as const] : []),
        ...(request.physicalEnvironment &&
        (request.shadowProfile === "vsm-directional-high" ||
          request.shadowProfile === "vsm-directional-bounded")
          ? ["shadow-sampling" as const]
          : []),
        ...(request.aoProfile !== "off" ? ["indirect-visibility" as const] : [])
      ];
    case "indirect-visibility":
      return ["visibility", "depth"];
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

function productSpec(product: FrameProduct, request: Extract<FrameProgramRequest, { kind: "scene" }>) {
  const spec = PRODUCT_SPEC[product];
  if (product !== "reconstructed-color") {
    return spec;
  }
  const policy = frameTemporalPolicy(request);
  const producer: FrameProgramStage = policy === "bypass" ? "temporal-bypass" : "fsr3";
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
      format: request.outputFormat
    });
    return Object.freeze({
      request,
      key,
      products: Object.freeze(["swapchain"] as FrameProduct[]),
      facts: Object.freeze([fact]),
      stages: Object.freeze(["clear-present"] as FrameProgramStage[]),
      bindingRoles: Object.freeze(["swapchain"]),
      directLighting: false,
      buildHzb: false
    });
  }
  const directLighting = request.hasLit;
  const buildHzb = request.previousHzb || request.currentHzbLateRecheck;
  const visiting = new Set<FrameProduct>();
  const visited = new Set<FrameProduct>();
  const ordered: FrameProduct[] = [];
  const requireProduct = (product: FrameProduct): void => {
    if (visited.has(product)) return;
    if (visiting.has(product)) throw new Error(`Frame Program product dependency cycle at ${product}`);
    if (!PRODUCT_SPEC[product]) throw new Error(`Frame Program has no producer for ${product}`);
    visiting.add(product);
    for (const dependency of dependencies(product, request)) {
      const expected = INPUT_CONTRACTS[product][dependency];
      const actual = PRODUCT_SPEC[dependency];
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
  if (request.surfaceCacheGiGather) {
    requireProduct("indirect-diffuse-residual");
  }
  const temporalDebug =
    request.debugView === RenderDebugViewValue.Velocity ||
    request.debugView === RenderDebugViewValue.HistoryValidity ||
    request.debugView === RenderDebugViewValue.Reactive;
  if (frameTemporalPolicy(request) !== "bypass" || temporalDebug) {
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
  const stages: FrameProgramStage[] = [
    "visibility",
    ...(buildHzb ? ["hzb" as const] : []),
    ...(directLighting ? ["local-light-work" as const] : []),
    ...(request.shadowProfile !== undefined &&
    request.shadowProfile !== "off" &&
    request.shadowProfile !== "shadow-disabled"
      ? ["vsm" as const]
      : []),
    ...(request.aoProfile !== "off" ? ["xe-gtao" as const] : []),
    ...(request.surfaceCacheGi ? ["surface-cache-gi" as const] : []),
    "surface",
    ...(request.surfaceCacheGiGather ? ["surface-cache-gi-gather" as const] : []),
    ...(isSssrProfile(request.reflectionProfile) ? ["sssr" as const] : []),
    ...(request.physicalEnvironment ? ["physical-sky" as const, "aerial" as const] : []),
    ...(request.authoredEnvironment ? ["authored-background" as const] : []),
    ...(frameTemporalPolicy(request) !== "bypass" || temporalDebug
      ? ["temporal-classification" as const]
      : []),
    frameTemporalPolicy(request) === "bypass" ? "temporal-bypass" : "fsr3",
    "radiometry",
    "bloom",
    ...(request.debugView !== undefined && request.debugView !== RenderDebugViewValue.None
      ? ["debug-view" as const]
      : []),
    "present"
  ];
  const facts = ordered.map((product): FrameProductFact => {
    const spec = productSpec(product, request);
    if (!stages.includes(spec.producer))
      throw new Error(`Frame Program lacks producer ${spec.producer} for ${product}`);
    const consumers: (FrameProgramStage | "canvas")[] = ordered
      .filter((candidate) => dependencies(candidate, request).includes(product))
      .map((candidate) => productSpec(candidate, request).producer);
    if (product === "swapchain") consumers.push("canvas");
    if (product === "indirect-diffuse-residual") {
      // This is a committed role read by the next frame's pre-Surface GI
      // stage, not a same-frame edge back from Surface to its producer.
      consumers.push("surface-cache-gi");
    }
    if (product === "hzb") {
      if (request.previousHzb || request.currentHzbLateRecheck) consumers.push("visibility");
    }
    const extent: readonly [number, number] | null =
      spec.domain === "gpu-work"
        ? null
        : spec.domain === "output-full"
          ? [request.outputWidth, request.outputHeight]
          : spec.domain === "internal-half"
            ? product === "indirect-diffuse" || product === "indirect-diffuse-residual"
              ? [Math.ceil(request.internalWidth / 2), Math.ceil(request.internalHeight / 2)]
              : [Math.max(1, request.internalWidth >>> 1), Math.max(1, request.internalHeight >>> 1)]
            : [request.internalWidth, request.internalHeight];
    return Object.freeze({
      ...spec,
      product,
      consumers: Object.freeze([...new Set(consumers)]),
      extent: extent === null ? null : Object.freeze(extent),
      format: product === "swapchain" ? request.outputFormat : spec.format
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
      ...(frameTemporalPolicy(request) !== "bypass" ? ["fsr3-history", "fsr3-constants"] : []),
      "temporal-seed-history",
      ...(isSssrProfile(request.reflectionProfile) ? ["sssr-owner-history", "sssr-settings"] : []),
      ...(buildHzb ? ["hzb"] : []),
      ...(request.shadowProfile !== undefined &&
      request.shadowProfile !== "off" &&
      request.shadowProfile !== "shadow-disabled"
        ? ["vsm"]
        : []),
      ...(request.physicalEnvironment || request.authoredEnvironment ? ["environment"] : [])
    ]),
    directLighting,
    buildHzb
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

import {
  DEFAULT_RENDERER_CONFIG,
  mergeRendererConfig,
  type RenderQuality,
  type RendererConfig,
  type RendererPreset
} from "../../engine/src/render/RendererConfig.ts";

function parseBoolFlag(query: URLSearchParams, key: string): boolean | undefined {
  if (!query.has(key)) return undefined;
  const raw = (query.get(key) ?? "").trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "off") return false;
  return true;
}

function parseQualityParam(query: URLSearchParams): RenderQuality | undefined {
  const raw = query.get("quality");
  if (raw === "balanced" || raw === "quality" || raw === "performance") return raw;
  return undefined;
}

function parsePresetParam(query: URLSearchParams): RendererPreset | undefined {
  const raw = query.get("preset");
  if (raw === "standard" || raw === "minimal") return raw;
  return undefined;
}

/**
 * Resolves the canonical RendererConfig for any standard EEngine example by layering:
 *   DEFAULT_RENDERER_CONFIG -> baseConfig (defaults to `{ preset: "standard" }`) -> uniform URL overrides.
 *
 * Supported URL parameters across all standard examples:
 *   `?preset=standard|minimal`, `?quality=balanced|quality|performance`, `?renderScale=0.5..1.0`,
 *   `?vsm=0|1`, `?ao=0|1`, `?ssr=0|1`, `?gi=0|1`, `?sky=0|1`,
 *   `?exposure=auto|fixed`, `?fixedExposure=<num>`, `?core8=0|1`.
 */
export function resolveExampleRendererConfig(
  baseConfig: RendererConfig = { preset: "standard" },
  query: URLSearchParams = new URLSearchParams(typeof location !== "undefined" ? location.search : "")
): RendererConfig {
  const baseWithPreset: RendererConfig =
    baseConfig.preset === undefined && baseConfig.quality === undefined && baseConfig.renderScale === undefined
      ? { preset: "standard", ...baseConfig }
      : baseConfig;

  let config = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, baseWithPreset);

  const presetOverride = parsePresetParam(query);
  const qualityOverride = parseQualityParam(query);
  const scaleRaw = query.get("renderScale");
  const renderScaleOverride =
    scaleRaw !== null && Number.isFinite(Number(scaleRaw)) && Number(scaleRaw) > 0 && Number(scaleRaw) <= 1
      ? Number(scaleRaw)
      : undefined;

  const vsm = parseBoolFlag(query, "vsm");
  const ao = parseBoolFlag(query, "ao");
  const ssr = parseBoolFlag(query, "ssr");
  const gi = parseBoolFlag(query, "gi");
  const sky = parseBoolFlag(query, "sky");
  const core8 = parseBoolFlag(query, "core8");
  const exposureMode = query.get("exposure");
  const fixedExposureRaw = query.get("fixedExposure");
  const fixedExposureOverride =
    fixedExposureRaw !== null && Number.isFinite(Number(fixedExposureRaw))
      ? Math.max(1e-6, Math.min(64, Number(fixedExposureRaw)))
      : undefined;
  const autoExposureOverride =
    exposureMode === "auto"
      ? true
      : exposureMode === "fixed" || query.has("performanceCapture") || fixedExposureOverride !== undefined
        ? false
        : undefined;

  const urlPatch: RendererConfig = {
    ...(presetOverride !== undefined ? { preset: presetOverride } : {}),
    ...(qualityOverride !== undefined ? { quality: qualityOverride } : {}),
    ...(renderScaleOverride !== undefined ? { renderScale: renderScaleOverride } : {}),
    ...(vsm !== undefined ? { enableVsm: vsm } : {}),
    ...(sky !== undefined ? { enablePhysicalEnvironment: sky } : {}),
    ...(ao !== undefined ? { ambientOcclusion: { enabled: ao } } : {}),
    ...(ssr !== undefined ? { screenSpaceReflections: { enabled: ssr } } : {}),
    ...(gi !== undefined ? { globalIllumination: { enabled: gi } } : {}),
    ...(autoExposureOverride !== undefined ? { autoExposure: autoExposureOverride } : {}),
    ...(fixedExposureOverride !== undefined ? { fixedExposure: fixedExposureOverride } : {}),
    ...(core8 ? { requiredLimits: { maxStorageBuffersPerShaderStage: 8 } } : {})
  };

  config = mergeRendererConfig(config, urlPatch);
  return config;
}

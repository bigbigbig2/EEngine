import {
  AMBIENT_OCCLUSION_DEFAULT_SETTINGS,
  type AmbientOcclusionSettings
} from "../../engine/src/render/ao/AmbientOcclusionSettings.ts";

export const AO_DEMO_PRESET: Readonly<AmbientOcclusionSettings> = Object.freeze({
  ...AMBIENT_OCCLUSION_DEFAULT_SETTINGS,
  mode: "fast"
});

export const AO_V6_PERFORMANCE_PRESET: Readonly<AmbientOcclusionSettings> = Object.freeze({
  ...AO_DEMO_PRESET,
  mode: "performance"
});

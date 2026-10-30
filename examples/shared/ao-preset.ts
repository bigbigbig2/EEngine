import {
  AMBIENT_OCCLUSION_DEFAULT_SETTINGS,
  type AmbientOcclusionSettings
} from "../../OEngine/src/render/ao/AmbientOcclusionSettings.ts";

export const AO_DEMO_PRESET: Readonly<AmbientOcclusionSettings> = Object.freeze({
  ...AMBIENT_OCCLUSION_DEFAULT_SETTINGS,
  quality: "ultra",
  denoisePasses: 3
});

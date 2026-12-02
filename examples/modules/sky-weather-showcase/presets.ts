import type { ShowcaseRuntimeState } from "./scene.ts";
import { LOOKOUT_ELEVATION } from "./terrain.ts";

export type CameraPoseId = "pergola" | "vista" | "nightDeck";

export interface CameraPose {
  readonly id: CameraPoseId;
  readonly key: string;
  readonly label: string;
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fov: number;
}

const Y = LOOKOUT_ELEVATION;

export const CAMERA_POSES: readonly CameraPose[] = [
  {
    id: "pergola",
    key: "1",
    label: "观景柱廊",
    position: [-7.5, Y + 2.2, 8.0],
    target: [5.5, Y + 5.5, -24.0],
    fov: 54
  },
  {
    id: "vista",
    key: "2",
    label: "开阔海天",
    position: [0.0, Y + 3.2, -9.5],
    target: [0.0, Y + 22.0, -240.0],
    fov: 56
  },
  {
    id: "nightDeck",
    key: "3",
    label: "夜色露台",
    position: [-7.5, Y + 2.2, 8.2],
    target: [2.5, Y + 7.5, -30.0],
    fov: 54
  }
];

export type MoodPresetId = "dawn" | "clear" | "night";

export interface MoodPreset {
  readonly id: MoodPresetId;
  readonly title: string;
  readonly recommendedCamera: CameraPoseId;
  readonly patch: Partial<ShowcaseRuntimeState>;
}

export const MOOD_PRESETS: readonly MoodPreset[] = [
  {
    id: "dawn",
    title: "日出 · 柱廊云隙光",
    recommendedCamera: "pergola",
    patch: {
      sunAzimuthDeg: 138,
      sunElevationDeg: 7.5,
      sunStrength: 1.8,
      hazeScale: 1.15,
      ozoneScale: 1.2,
      rayleighScale: 1.0,
      moonIntensity: 0.0,
      starIntensity: 0.0,
      skyLuminanceScale: 1.5,
      exposure: 4.2,
      bloom: true,
      fogEnabled: true,
      froxelEnabled: true,
      froxelQuality: "balanced",
      visibilityKm: 7.5,
      baseHeight: 36,
      heightFalloff: 0.022,
      secondDensity: 1.8,
      secondBaseHeight: 6,
      secondHeightFalloff: 0.055,
      phaseG: 0.72,
      noiseStrength: 0.32,
      noiseScale: 0.022,
      temporalBlend: 0.9,
      fogShadows: true,
      fogLocalLights: true,
      localVolumesEnabled: true,
      skyContribution: 0.85,
      lightShaftsEnabled: true,
      lightShaftsIntensity: 0.35,
      lightShaftsDecay: 0.94,
      lightShaftsDensity: 0.85,
      windDirectionDeg: 35,
      windSpeed: 6.5,
      windGust: 0.3,
      cloudsEnabled: true,
      cloudQuality: "balanced",
      cloudCoverage: 0.56,
      cloudType: 0.62,
      cirrusCoverage: 0.36,
      cloudBaseAltitude: 1300,
      cloudThickness: 2800,
      cloudDensityScale: 0.060,
      lanternIntensity: 3.0
    }
  },
  {
    id: "clear",
    title: "晴空 · 海天积云",
    recommendedCamera: "vista",
    patch: {
      sunAzimuthDeg: 126,
      sunElevationDeg: 32.0,
      sunStrength: 1.8,
      hazeScale: 0.85,
      ozoneScale: 1.05,
      rayleighScale: 1.0,
      moonIntensity: 0.0,
      starIntensity: 0.0,
      skyLuminanceScale: 1.5,
      exposure: 5.0,
      bloom: true,
      fogEnabled: true,
      froxelEnabled: true,
      froxelQuality: "balanced",
      visibilityKm: 22.0,
      baseHeight: 30,
      heightFalloff: 0.014,
      secondDensity: 0.45,
      secondBaseHeight: 4,
      secondHeightFalloff: 0.05,
      phaseG: 0.62,
      noiseStrength: 0.14,
      noiseScale: 0.018,
      temporalBlend: 0.9,
      fogShadows: true,
      fogLocalLights: false,
      localVolumesEnabled: false,
      skyContribution: 1.0,
      lightShaftsEnabled: false,
      windDirectionDeg: 45,
      windSpeed: 5.5,
      windGust: 0.22,
      cloudsEnabled: true,
      cloudQuality: "balanced",
      cloudCoverage: 0.52,
      cloudType: 0.64,
      cirrusCoverage: 0.32,
      cloudBaseAltitude: 1400,
      cloudThickness: 3000,
      cloudDensityScale: 0.058,
      lanternIntensity: 0
    }
  },
  {
    id: "night",
    title: "月夜 · 繁星流云",
    recommendedCamera: "nightDeck",
    patch: {
      sunAzimuthDeg: 250,
      sunElevationDeg: -15.0,
      sunStrength: 1.2,
      hazeScale: 0.95,
      ozoneScale: 1.0,
      rayleighScale: 1.0,
      moonAzimuthDeg: 158,
      moonElevationDeg: 22.0,
      moonIntensity: 0.85,
      starIntensity: 2.2,
      skyLuminanceScale: 1.2,
      exposure: 11.5,
      bloom: true,
      fogEnabled: true,
      froxelEnabled: true,
      froxelQuality: "balanced",
      visibilityKm: 4.5,
      baseHeight: 34,
      heightFalloff: 0.024,
      secondDensity: 1.2,
      secondBaseHeight: 6,
      secondHeightFalloff: 0.045,
      phaseG: 0.6,
      noiseStrength: 0.28,
      noiseScale: 0.022,
      temporalBlend: 0.9,
      fogShadows: false,
      fogLocalLights: true,
      localVolumesEnabled: true,
      skyContribution: 0.9,
      lightShaftsEnabled: false,
      windDirectionDeg: 210,
      windSpeed: 4.8,
      windGust: 0.2,
      cloudsEnabled: true,
      cloudQuality: "balanced",
      cloudCoverage: 0.46,
      cloudType: 0.48,
      cirrusCoverage: 0.32,
      cloudBaseAltitude: 1400,
      cloudThickness: 2200,
      cloudDensityScale: 0.050,
      lanternIntensity: 14.0
    }
  }
];

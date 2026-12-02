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
    label: "1 · 观景长廊",
    position: [-5.6, Y + 1.85, 5.4],
    target: [2.4, Y + 9.4, -42.0],
    fov: 52
  },
  {
    id: "vista",
    key: "2",
    label: "2 · 湖谷远峰",
    position: [-0.8, Y + 2.1, -5.6],
    target: [0.0, Y + 48.0, -180.0],
    fov: 54
  },
  {
    id: "nightDeck",
    key: "3",
    label: "3 · 守夜灯火",
    position: [-7.2, Y + 1.85, 6.2],
    target: [0.6, Y + 7.0, -38.0],
    fov: 56
  }
];

export type MoodPresetId = "dawn" | "clear" | "night";

export interface MoodPreset {
  readonly id: MoodPresetId;
  readonly title: string;
  readonly subtitle: string;
  readonly recommendedCamera: CameraPoseId;
  readonly patch: Partial<ShowcaseRuntimeState>;
}

export const MOOD_PRESETS: readonly MoodPreset[] = [
  {
    id: "dawn",
    title: "清晨谷雾 · 云隙体积光",
    subtitle: "低太阳斜穿东侧格栅长廊与积云隙：W3 物理体积云银边 + BSM 云隙光 + W2 冰川湖谷双层流雾",
    recommendedCamera: "pergola",
    patch: {
      sunAzimuthDeg: 122,
      sunElevationDeg: 13.0,
      sunStrength: 2.1,
      hazeScale: 1.0,
      ozoneScale: 1.25,
      rayleighScale: 1.0,
      moonIntensity: 0.0,
      starIntensity: 0.0,
      skyLuminanceScale: 2.0,
      exposure: 4.3,
      bloom: true,
      fogEnabled: true,
      froxelEnabled: true,
      froxelQuality: "balanced",
      visibilityKm: 4.5,
      baseHeight: 154,
      heightFalloff: 0.026,
      secondDensity: 3.6,
      secondBaseHeight: 38,
      secondHeightFalloff: 0.038,
      phaseG: 0.72,
      noiseStrength: 0.48,
      noiseScale: 0.026,
      temporalBlend: 0.9,
      fogShadows: true,
      fogLocalLights: true,
      localVolumesEnabled: true,
      skyContribution: 0.85,
      lightShaftsEnabled: true,
      lightShaftsIntensity: 0.42,
      lightShaftsDecay: 0.94,
      lightShaftsDensity: 0.86,
      windDirectionDeg: 35,
      windSpeed: 7.0,
      windGust: 0.35,
      cloudsEnabled: true,
      cloudQuality: "balanced",
      cloudCoverage: 0.56,
      cloudType: 0.62,
      cirrusCoverage: 0.36,
      cloudBaseAltitude: 1150,
      cloudThickness: 2300,
      cloudDensityScale: 0.072,
      lanternIntensity: 3.5
    }
  },
  {
    id: "clear",
    title: "晴空积云 · 远山云影",
    subtitle: "高太阳 38° 阿尔卑斯晴空积云 + 高空 2D 卷云 + 2-Cascade BSM 山谷流云阴影与湖面反射",
    recommendedCamera: "vista",
    patch: {
      sunAzimuthDeg: 112,
      sunElevationDeg: 38.0,
      sunStrength: 2.0,
      hazeScale: 0.72,
      ozoneScale: 1.05,
      rayleighScale: 1.0,
      moonIntensity: 0.0,
      starIntensity: 0.0,
      skyLuminanceScale: 2.0,
      exposure: 3.5,
      bloom: true,
      fogEnabled: true,
      froxelEnabled: true,
      froxelQuality: "balanced",
      visibilityKm: 18.0,
      baseHeight: 110,
      heightFalloff: 0.014,
      secondDensity: 0.6,
      secondBaseHeight: 30,
      secondHeightFalloff: 0.045,
      phaseG: 0.62,
      noiseStrength: 0.15,
      noiseScale: 0.02,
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
      cloudCoverage: 0.54,
      cloudType: 0.68,
      cirrusCoverage: 0.34,
      cloudBaseAltitude: 1300,
      cloudThickness: 2400,
      cloudDensityScale: 0.078,
      lanternIntensity: 0
    }
  },
  {
    id: "night",
    title: "月夜流云 · 繁星灯火",
    subtitle: "太阳 -15° 物理月夜：月光照亮银蓝流云与高空卷云 + 清晰云隙繁星 + 观景台暖灯雾辉",
    recommendedCamera: "nightDeck",
    patch: {
      sunAzimuthDeg: 250,
      sunElevationDeg: -15.0,
      sunStrength: 1.8,
      hazeScale: 1.0,
      ozoneScale: 1.0,
      rayleighScale: 1.0,
      moonAzimuthDeg: 164,
      moonElevationDeg: 20.5,
      moonIntensity: 0.45,
      starIntensity: 2.2,
      skyLuminanceScale: 2.2,
      exposure: 6.2,
      bloom: true,
      fogEnabled: true,
      froxelEnabled: true,
      froxelQuality: "balanced",
      visibilityKm: 1.8,
      baseHeight: 156,
      heightFalloff: 0.028,
      secondDensity: 2.2,
      secondBaseHeight: 42,
      secondHeightFalloff: 0.04,
      phaseG: 0.6,
      noiseStrength: 0.35,
      noiseScale: 0.026,
      temporalBlend: 0.9,
      fogShadows: false,
      fogLocalLights: true,
      localVolumesEnabled: true,
      skyContribution: 0.9,
      lightShaftsEnabled: false,
      windDirectionDeg: 210,
      windSpeed: 5.0,
      windGust: 0.2,
      cloudsEnabled: true,
      cloudQuality: "balanced",
      cloudCoverage: 0.46,
      cloudType: 0.45,
      cirrusCoverage: 0.34,
      cloudBaseAltitude: 1350,
      cloudThickness: 1900,
      cloudDensityScale: 0.062,
      lanternIntensity: 18.0
    }
  }
];

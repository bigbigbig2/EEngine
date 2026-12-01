import type { ShowcaseRuntimeState } from "./scene.ts";
import { SANCTUARY_ELEVATION } from "./terrain.ts";

export type CameraPoseId = "colonnade" | "panorama" | "gorge" | "glass" | "nightLantern" | "aerial";

export interface CameraPose {
  readonly id: CameraPoseId;
  readonly key: string;
  readonly label: string;
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fov: number;
}

const Y = SANCTUARY_ELEVATION;

export const CAMERA_POSES: readonly CameraPose[] = [
  {
    id: "colonnade",
    key: "1",
    label: "1 · 柱廊丁达尔",
    position: [-8.6, Y + 2.35, 7.6],
    target: [9.5, Y + 4.2, -9.5],
    fov: 50
  },
  {
    id: "panorama",
    key: "2",
    label: "2 · 观景全景",
    position: [0.0, Y + 3.8, 4.5],
    target: [0.0, Y + 4.5, -60.0],
    fov: 52
  },
  {
    id: "gorge",
    key: "3",
    label: "3 · 谷底流雾",
    position: [-42.0, Y - 10.0, -34.0],
    target: [8.0, Y - 38.0, -230.0],
    fov: 52
  },
  {
    id: "glass",
    key: "4",
    label: "4 · 琉璃观雾",
    position: [-2.2, Y + 1.85, -8.5],
    target: [-1.5, Y + 1.4, -65.0],
    fov: 48
  },
  {
    id: "nightLantern",
    key: "5",
    label: "5 · 守夜灯火",
    position: [-8.2, Y + 2.2, 6.6],
    target: [2.5, Y + 5.6, -22.0],
    fov: 54
  },
  {
    id: "aerial",
    key: "6",
    label: "6 · 鹰眼全局",
    position: [130.0, Y + 125.0, 115.0],
    target: [0.0, Y - 10.0, -350.0],
    fov: 48
  }
];

export type MoodPresetId = "dawn" | "alpine" | "misty" | "dusk" | "night" | "bare";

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
    title: "黄金晨光",
    subtitle: "低太阳 12° 斜穿东侧石廊与主山垭口：VSM 体积光柱 + 远景太阳光束 + 谷底晨雾",
    recommendedCamera: "panorama",
    patch: {
      sunAzimuthDeg: 148,
      sunElevationDeg: 11.5,
      sunStrength: 1.0,
      hazeScale: 1.05,
      ozoneScale: 1.15,
      rayleighScale: 1.0,
      moonIntensity: 0.0,
      starIntensity: 0.0,
      skyLuminanceScale: 1.0,
      exposure: 12.8,
      bloom: true,
      fogEnabled: true,
      froxelEnabled: true,
      froxelQuality: "balanced",
      visibilityKm: 3.4,
      baseHeight: 118,
      heightFalloff: 0.017,
      secondDensity: 3.2,
      secondBaseHeight: 42,
      secondHeightFalloff: 0.042,
      phaseG: 0.72,
      noiseStrength: 0.36,
      noiseScale: 0.022,
      temporalBlend: 0.9,
      fogShadows: true,
      fogLocalLights: true,
      localVolumesEnabled: true,
      skyContribution: 1.0,
      lightShaftsEnabled: true,
      lightShaftsIntensity: 0.34,
      lightShaftsDecay: 0.94,
      lightShaftsDensity: 0.85,
      windDirectionDeg: 28,
      windSpeed: 7.5,
      windGust: 0.35,
      lanternIntensity: 4.5
    }
  },
  {
    id: "alpine",
    title: "阿尔卑斯晴昼",
    subtitle: "高太阳 44° 清透大气：检验 Hillaire 瑞利蓝天、三道远山空气透视与雪峰通透度",
    recommendedCamera: "panorama",
    patch: {
      sunAzimuthDeg: 136,
      sunElevationDeg: 44.0,
      sunStrength: 1.0,
      hazeScale: 0.65,
      ozoneScale: 1.05,
      rayleighScale: 1.0,
      moonIntensity: 0.0,
      starIntensity: 0.0,
      skyLuminanceScale: 1.0,
      exposure: 11.5,
      bloom: true,
      fogEnabled: true,
      froxelEnabled: true,
      froxelQuality: "balanced",
      visibilityKm: 18.0,
      baseHeight: 92,
      heightFalloff: 0.012,
      secondDensity: 0.8,
      secondBaseHeight: 34,
      secondHeightFalloff: 0.048,
      phaseG: 0.65,
      noiseStrength: 0.16,
      noiseScale: 0.02,
      temporalBlend: 0.9,
      fogShadows: true,
      fogLocalLights: false,
      localVolumesEnabled: false,
      skyContribution: 1.0,
      lightShaftsEnabled: false,
      windDirectionDeg: 45,
      windSpeed: 5.0,
      windGust: 0.2,
      lanternIntensity: 0
    }
  },
  {
    id: "misty",
    title: "深谷浓雾",
    subtitle: "强双层贴地谷雾 + 风驱 3D 雾噪 + 局部峡谷雾团：专测 W2 Froxel 体积散射与 300m 接缝",
    recommendedCamera: "gorge",
    patch: {
      sunAzimuthDeg: 126,
      sunElevationDeg: 20.0,
      sunStrength: 1.0,
      hazeScale: 1.35,
      ozoneScale: 1.0,
      rayleighScale: 1.0,
      moonIntensity: 0.0,
      starIntensity: 0.0,
      skyLuminanceScale: 1.0,
      exposure: 11.5,
      bloom: true,
      fogEnabled: true,
      froxelEnabled: true,
      froxelQuality: "balanced",
      visibilityKm: 2.2,
      baseHeight: 108,
      heightFalloff: 0.024,
      secondDensity: 5.5,
      secondBaseHeight: 48,
      secondHeightFalloff: 0.044,
      phaseG: 0.68,
      noiseStrength: 0.55,
      noiseScale: 0.028,
      temporalBlend: 0.9,
      fogShadows: true,
      fogLocalLights: true,
      localVolumesEnabled: true,
      skyContribution: 1.05,
      lightShaftsEnabled: true,
      lightShaftsIntensity: 0.24,
      lightShaftsDecay: 0.93,
      lightShaftsDensity: 0.82,
      windDirectionDeg: 15,
      windSpeed: 13.0,
      windGust: 0.55,
      lanternIntensity: 6.5
    }
  },
  {
    id: "dusk",
    title: "暮色余晖",
    subtitle: "太阳 3.5° 擦山脊：高臭氧紫蓝天顶 + 琥珀红地平线 + 长廊暖黄灯火与冷雾撞色",
    recommendedCamera: "colonnade",
    patch: {
      sunAzimuthDeg: 140,
      sunElevationDeg: 4.8,
      sunStrength: 1.05,
      hazeScale: 1.45,
      ozoneScale: 2.1,
      rayleighScale: 1.05,
      moonIntensity: 0.04,
      starIntensity: 0.2,
      skyLuminanceScale: 1.15,
      exposure: 17.5,
      bloom: true,
      fogEnabled: true,
      froxelEnabled: true,
      froxelQuality: "balanced",
      visibilityKm: 2.8,
      baseHeight: 118,
      heightFalloff: 0.017,
      secondDensity: 2.8,
      secondBaseHeight: 42,
      secondHeightFalloff: 0.045,
      phaseG: 0.74,
      noiseStrength: 0.35,
      noiseScale: 0.022,
      temporalBlend: 0.9,
      fogShadows: true,
      fogLocalLights: true,
      localVolumesEnabled: true,
      skyContribution: 1.0,
      lightShaftsEnabled: true,
      lightShaftsIntensity: 0.42,
      lightShaftsDecay: 0.94,
      lightShaftsDensity: 0.88,
      windDirectionDeg: 320,
      windSpeed: 6.5,
      windGust: 0.3,
      lanternIntensity: 9.5
    }
  },
  {
    id: "night",
    title: "月夜星河",
    subtitle: "太阳 -14° 物理夜空：月光大气散射 + 繁星 + 四盏火盆点光源在近景 Froxel 雾中的暖光晕",
    recommendedCamera: "nightLantern",
    patch: {
      sunAzimuthDeg: 250,
      sunElevationDeg: -14.0,
      sunStrength: 1.0,
      hazeScale: 1.0,
      ozoneScale: 1.0,
      rayleighScale: 1.0,
      moonAzimuthDeg: 162,
      moonElevationDeg: 17.0,
      moonIntensity: 0.24,
      starIntensity: 2.0,
      skyLuminanceScale: 1.45,
      exposure: 22.0,
      bloom: true,
      fogEnabled: true,
      froxelEnabled: true,
      froxelQuality: "balanced",
      visibilityKm: 2.6,
      baseHeight: 118,
      heightFalloff: 0.02,
      secondDensity: 2.4,
      secondBaseHeight: 44,
      secondHeightFalloff: 0.045,
      phaseG: 0.62,
      noiseStrength: 0.32,
      noiseScale: 0.024,
      temporalBlend: 0.9,
      fogShadows: false,
      fogLocalLights: true,
      localVolumesEnabled: true,
      skyContribution: 1.0,
      lightShaftsEnabled: false,
      windDirectionDeg: 210,
      windSpeed: 4.5,
      windGust: 0.2,
      lanternIntensity: 10.5
    }
  },
  {
    id: "bare",
    title: "裸跑基准 (雾/光束全关)",
    subtitle: "一键关闭 W2 体积雾与太阳光束，验证 A5 严格 0 Pass / 0.00 MiB 显存与基准帧率",
    recommendedCamera: "panorama",
    patch: {
      sunAzimuthDeg: 148,
      sunElevationDeg: 11.5,
      sunStrength: 1.0,
      hazeScale: 1.05,
      ozoneScale: 1.15,
      rayleighScale: 1.0,
      moonIntensity: 0.0,
      starIntensity: 0.0,
      skyLuminanceScale: 1.0,
      exposure: 12.8,
      bloom: true,
      fogEnabled: false,
      froxelEnabled: false,
      lightShaftsEnabled: false,
      localVolumesEnabled: false,
      lanternIntensity: 0
    }
  }
];

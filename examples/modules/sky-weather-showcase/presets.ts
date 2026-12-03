import type { WeatherPresetId } from "../../../engine/src/index.ts";

export type CameraPoseId = "horizon" | "plaza" | "sunriseMist" | "colonnade" | "nightPlaza" | "shelter";

export interface CameraPose {
  readonly id: CameraPoseId;
  readonly key: string;
  readonly label: string;
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fov: number;
}

export const CAMERA_POSES: readonly CameraPose[] = [
  {
    id: "plaza",
    key: "1",
    label: "1 · 几何广场",
    position: [-12.5, 2.8, 14.8],
    target: [0.8, 3.8, -5.0],
    fov: 55
  },
  {
    id: "horizon",
    key: "2",
    label: "2 · 地平线云海",
    position: [-30.0, 42.0, 160.0],
    target: [-680.0, 320.0, -2400.0],
    fov: 58
  },
  {
    id: "sunriseMist",
    key: "3",
    label: "3 · 清晨柱廊逆光",
    position: [11.2, 2.1, 9.4],
    target: [-2.0, 2.8, -5.2],
    fov: 54
  },
  {
    id: "colonnade",
    key: "4",
    label: "4 · 黄昏柱廊体积光",
    position: [-7.2, 2.0, 2.3],
    target: [5.6, 2.8, -0.5],
    fov: 54
  },
  {
    id: "nightPlaza",
    key: "5",
    label: "5 · 月夜广场",
    position: [-10.5, 2.6, 11.8],
    target: [1.2, 4.4, -8.0],
    fov: 54
  },
  {
    id: "shelter",
    key: "6",
    label: "6 · 凉亭内防雨视角",
    position: [3.8, 2.0, 2.8],
    target: [-2.2, 2.2, -1.5],
    fov: 56
  }
];

/** Backward-compatible camera aliases for automated verification scripts. */
export const LEGACY_CAMERA_MAP: Readonly<Record<string, CameraPoseId>> = {
  vista: "horizon",
  pergola: "colonnade",
  nightDeck: "nightPlaza"
};

export interface ShowcaseMoodMapping {
  readonly preset: WeatherPresetId;
  readonly label: string;
  readonly recommendedCamera: CameraPoseId;
  readonly timeOfDay: number;
  readonly localMist: boolean;
  readonly localMistDensity: number;
  readonly froxelMaxDistance: number;
}

export const SHOWCASE_PRESETS: readonly ShowcaseMoodMapping[] = [
  { preset: "partlyCloudy", label: "银边云海 · 晴间多云", recommendedCamera: "plaza", timeOfDay: 9.05, localMist: false, localMistDensity: 0.0, froxelMaxDistance: 240 },
  { preset: "fairCumulus", label: "午后 · 蓬松积云", recommendedCamera: "horizon", timeOfDay: 12.8, localMist: false, localMistDensity: 0.0, froxelMaxDistance: 300 },
  { preset: "morningMist", label: "清晨 · 晨雾体积光", recommendedCamera: "sunriseMist", timeOfDay: 7.45, localMist: true, localMistDensity: 1.1, froxelMaxDistance: 95 },
  { preset: "goldenDusk", label: "黄昏 · 柱廊体积光", recommendedCamera: "colonnade", timeOfDay: 16.55, localMist: true, localMistDensity: 1.05, froxelMaxDistance: 95 },
  { preset: "overcast", label: "厚云阴天", recommendedCamera: "horizon", timeOfDay: 14.0, localMist: true, localMistDensity: 0.45, froxelMaxDistance: 220 },
  { preset: "moonlitNight", label: "月夜 · 繁星流云", recommendedCamera: "nightPlaza", timeOfDay: 23.3, localMist: true, localMistDensity: 0.38, froxelMaxDistance: 160 },
  { preset: "lightRain", label: "细雨蒙蒙 · 防雨遮挡", recommendedCamera: "plaza", timeOfDay: 15.0, localMist: false, localMistDensity: 0.0, froxelMaxDistance: 200 },
  { preset: "storm", label: "雷暴大雨 · 暴风骤雨", recommendedCamera: "shelter", timeOfDay: 14.8, localMist: false, localMistDensity: 0.0, froxelMaxDistance: 180 },
  { preset: "snowfall", label: "静谧降雪 · 旋风飘雪", recommendedCamera: "plaza", timeOfDay: 11.2, localMist: false, localMistDensity: 0.0, froxelMaxDistance: 200 },
  { preset: "blizzard", label: "暴风雪 · 强风雪帘", recommendedCamera: "shelter", timeOfDay: 14.0, localMist: false, localMistDensity: 0.0, froxelMaxDistance: 160 },
  { preset: "clear", label: "晴空万里", recommendedCamera: "plaza", timeOfDay: 13.0, localMist: false, localMistDensity: 0.0, froxelMaxDistance: 300 }
];

/** Backward-compatible mood alias map for automated verification scripts. */
export const LEGACY_MOOD_MAP: Readonly<Record<string, WeatherPresetId>> = {
  dawn: "goldenDusk",
  clear: "fairCumulus",
  night: "moonlitNight"
};

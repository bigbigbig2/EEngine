import type { WeatherPresetId } from "../../../engine/src/index.ts";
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

export interface ShowcaseMoodMapping {
  readonly preset: WeatherPresetId;
  readonly label: string;
  readonly recommendedCamera: CameraPoseId;
  readonly timeOfDay: number;
  readonly localMist: boolean;
}

export const SHOWCASE_PRESETS: readonly ShowcaseMoodMapping[] = [
  { preset: "goldenDusk", label: "黄昏 · 柱廊云隙光", recommendedCamera: "pergola", timeOfDay: 16.75, localMist: true },
  { preset: "morningMist", label: "清晨 · 薄雾海天", recommendedCamera: "vista", timeOfDay: 6.95, localMist: true },
  { preset: "fairCumulus", label: "晴空 · 海天积云", recommendedCamera: "vista", timeOfDay: 12.8, localMist: false },
  { preset: "partlyCloudy", label: "多云间晴", recommendedCamera: "vista", timeOfDay: 10.6, localMist: false },
  { preset: "overcast", label: "厚云阴天", recommendedCamera: "vista", timeOfDay: 14.0, localMist: true },
  { preset: "moonlitNight", label: "月夜 · 繁星流云", recommendedCamera: "nightDeck", timeOfDay: 23.3, localMist: true },
  { preset: "clear", label: "晴空万里", recommendedCamera: "vista", timeOfDay: 13.0, localMist: false }
];

/** Backward-compatible mood alias map for automated verification scripts. */
export const LEGACY_MOOD_MAP: Readonly<Record<string, WeatherPresetId>> = {
  dawn: "goldenDusk",
  clear: "fairCumulus",
  night: "moonlitNight"
};

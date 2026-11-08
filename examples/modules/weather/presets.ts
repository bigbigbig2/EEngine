import type { CloudLayerInput } from "../../../engine/src/index.ts";

export type WeatherPresetId = "golden" | "clear" | "passage" | "shafts" | "fog";
export type CameraId = "panorama" | "shadows" | "light" | "fog";
export const CAMERAS = {
  panorama: { label: "Panorama", position: [1000, 1650, 4600], target: [-1200, 850, -15500] },
  shadows: { label: "Cloud Shadows", position: [3200, 2900, 1800], target: [-2500, 800, -6200] },
  light: { label: "Volumetric Light", position: [-800, 900, 1500], target: [-3500, 1250, -9000] },
  fog: { label: "Valley Fog", position: [-600, 510, -1600], target: [1000, 700, -15500] }
} as const;
const cloud = (altitude: number, thickness: number, density: number, detail: number): CloudLayerInput => ({
  altitude,
  thickness,
  density,
  shape: 1,
  detail,
  weatherExponent: 1.2,
  heightBias: 0.35,
  filterWidth: 0.6,
  profile: [0, 0, 0.75, 0.25]
});
export interface WeatherPreset {
  title: string;
  subtitle: string;
  azimuth: number;
  elevation: number;
  strength: number;
  exposure: number;
  sky: number;
  coverage: number;
  layers: CloudLayerInput[];
  wind: [number, number];
  playing: boolean;
  camera: CameraId;
  fog: {
    enabled: boolean;
    visibilityKm: number;
    baseHeight: number;
    falloff: number;
    g: number;
    local: boolean;
    localDensity: number;
  };
}
const base: WeatherPreset = {
  title: "Golden Horizon",
  subtitle: "晨光山谷",
  azimuth: 210,
  elevation: 11,
  strength: 0.85,
  exposure: 12,
  sky: 1,
  coverage: 0.27,
  layers: [cloud(4200, 1600, 0.014, 0.8), cloud(7900, 1300, 0.005, 0.6), cloud(11500, 450, 0.0015, 0.2)],
  wind: [18, 7],
  playing: false,
  camera: "panorama",
  fog: {
    enabled: false,
    visibilityKm: 70,
    baseHeight: 350,
    falloff: 0.004,
    g: 0.35,
    local: false,
    localDensity: 0.15
  }
};
export const WEATHER_PRESETS: Record<WeatherPresetId, WeatherPreset> = {
  golden: base,
  clear: {
    ...base,
    title: "Clear Day",
    subtitle: "晴朗高空",
    azimuth: 125,
    elevation: 48,
    strength: 0.9,
    exposure: 10,
    coverage: 0.12,
    layers: [cloud(4800, 1300, 0.006, 0.6), cloud(8500, 1200, 0.002, 0.5), cloud(12000, 400, 0.001, 0.2)]
  },
  passage: {
    ...base,
    title: "Cloud Passage",
    subtitle: "流云与云影",
    azimuth: 225,
    elevation: 27,
    exposure: 11,
    coverage: 0.5,
    wind: [45, 16],
    playing: true,
    camera: "shadows",
    layers: [cloud(3900, 2100, 0.026, 1), cloud(7600, 1600, 0.012, 0.8), cloud(11300, 650, 0.003, 0.3)]
  },
  shafts: {
    ...base,
    title: "Sun Shafts",
    subtitle: "云隙光柱",
    azimuth: 210,
    elevation: 25,
    exposure: 12,
    coverage: 0.8,
    camera: "light",
    layers: [
      { ...cloud(3700, 1800, 0.04, 0), shape: 0, filterWidth: 0.1, weatherExponent: 1 },
      cloud(7400, 1200, 0, 0.6),
      cloud(11200, 450, 0, 0.2)
    ],
    fog: {
      enabled: true,
      visibilityKm: 30,
      baseHeight: 650,
      falloff: 0.0015,
      g: 0.65,
      local: false,
      localDensity: 0.15
    }
  },
  fog: {
    ...base,
    title: "Valley Fog",
    subtitle: "低谷晨雾",
    camera: "fog",
    elevation: 12,
    coverage: 0.3,
    fog: {
      enabled: true,
      visibilityKm: 24,
      baseHeight: 400,
      falloff: 0.007,
      g: 0.35,
      local: true,
      localDensity: 0.24
    }
  }
};

/** Authored overcast breaks: cloud density holes extend along the solar
 * projection through the full layer thickness. Real transport produces beams. */
export function cloudBreakField() {
  const width = 512,
    height = 512,
    rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const wx = ((x > 256 ? x - 512 : x) / 512) * 100000;
      const wz = ((y > 256 ? y - 512 : y) / 512) * 100000;
      let hole = 0;
      for (const [cx, cz] of [
        [-4500, -7500],
        [-8500, -14500],
        [-1000, -16000]
      ]) {
        const dx = wx - cx!,
          dz = wz - cz!;
        const along = dx * 0.5 + dz * 0.866,
          cross = dx * 0.866 - dz * 0.5;
        hole = Math.max(hole, Math.exp(-((along / 5500) ** 2 + (cross / 1000) ** 2)));
      }
      const at = (y * width + x) * 4;
      rgba[at] = Math.round(255 * (1 - hole));
      rgba[at + 3] = 255;
    }
  }
  return { width, height, rgba };
}

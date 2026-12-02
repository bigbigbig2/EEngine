export type IslandPresetId = "golden" | "sunset" | "night";
export type CameraId = "aerial" | "meadow" | "coast";

/** Sun azimuth 200° points the light roughly toward -Z. `ground` cameras store
 * heights above the island surface; the others use absolute heights. */
export const CAMERAS = {
  aerial: { label: "俯瞰海岛", position: [420, 260, 460], target: [0, 15, 0], ground: false },
  meadow: { label: "草地低机位", position: [-30, 1.7, 40], target: [-70, 2.5, -20], ground: true },
  coast: { label: "海岸", position: [-175, 5, -382], target: [-40, 12, -110], ground: false }
} as const;

export interface IslandPreset {
  title: string;
  subtitle: string;
  description: string;
  azimuth: number;
  elevation: number;
  /** Multiplies the reference solar irradiance. */
  strength: number;
  tint: [number, number, number];
  exposure: number;
  sky: number;
  bloom: boolean;
  coverage: number;
  cloudType: number;
  cirrusCoverage: number;
  cloudBaseAltitude: number;
  cloudThickness: number;
  densityScale: number;
  wind: [number, number];
  camera: CameraId;
  fog: { enabled: boolean; visibilityKm: number; falloff: number; g: number };
}

export const ISLAND_PRESETS: Record<IslandPresetId, IslandPreset> = {
  golden: {
    title: "Golden Hour",
    subtitle: "低角度暖光",
    description: "太阳高度 4° · 积云与高空卷云 · 高度雾 + 太阳体积散射 · Bloom",
    azimuth: 200,
    elevation: 4,
    strength: 0.8,
    tint: [1, 1, 1],
    exposure: 12,
    sky: 1,
    bloom: true,
    coverage: 0.32,
    cloudType: 0.62,
    cirrusCoverage: 0.3,
    cloudBaseAltitude: 1800,
    cloudThickness: 2400,
    densityScale: 0.056,
    wind: [14, 5],
    camera: "meadow",
    fog: { enabled: true, visibilityKm: 45, falloff: 0.006, g: 0.55 }
  },
  sunset: {
    title: "Sunset",
    subtitle: "海上日落",
    description: "太阳高度 1° · 中高层卷层云 · 更浓的低层水汽",
    azimuth: 200,
    elevation: 1,
    strength: 0.7,
    tint: [1, 1, 1],
    exposure: 14,
    sky: 1,
    bloom: true,
    coverage: 0.42,
    cloudType: 0.52,
    cirrusCoverage: 0.45,
    cloudBaseAltitude: 2000,
    cloudThickness: 2200,
    densityScale: 0.05,
    wind: [10, 3],
    camera: "coast",
    fog: { enabled: true, visibilityKm: 28, falloff: 0.008, g: 0.65 }
  },
  night: {
    title: "Moonlight",
    subtitle: "月夜",
    description: "低亮度冷色月光与流云",
    azimuth: 160,
    elevation: 28,
    strength: 0.04,
    tint: [0.78, 0.86, 1.12],
    exposure: 60,
    sky: 0.6,
    bloom: true,
    coverage: 0.35,
    cloudType: 0.48,
    cirrusCoverage: 0.3,
    cloudBaseAltitude: 2200,
    cloudThickness: 2000,
    densityScale: 0.048,
    wind: [8, 2],
    camera: "coast",
    fog: { enabled: true, visibilityKm: 35, falloff: 0.006, g: 0.5 }
  }
};

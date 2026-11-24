import type { CloudLayerInput } from "../../../engine/src/index.ts";

export type SkyPresetId = "day" | "cirrus" | "dusk" | "sunset" | "moon";
export type CameraViewId = "sky" | "template";

/** Cloud layer helper. Distances are metres; density is the per-layer
 * extinction scale used by the engine cloud transport. */
export const cloudLayer = (
  altitude: number,
  thickness: number,
  density: number,
  detail: number,
  overrides: Partial<CloudLayerInput> = {}
): CloudLayerInput => ({
  altitude,
  thickness,
  density,
  shape: 1,
  detail,
  weatherExponent: 1.2,
  heightBias: 0.35,
  filterWidth: 0.6,
  profile: [0, 0, 0.75, 0.25],
  ...overrides
});

export interface SkyFogPreset {
  enabled: boolean;
  visibilityKm: number;
  baseHeight: number;
  falloff: number;
  g: number;
}

export interface SkyPreset {
  label: string;
  reference: string;
  /** Sun direction: azimuth 0° = +Z, 90° = +X. */
  azimuth: number;
  elevation: number;
  /** Multiplier on the reference solar irradiance. */
  strength: number;
  /** sRGB tint applied to the solar irradiance (white = physical). */
  tint: string;
  skyScale: number;
  /** Extra scale on surface sky light only (IBL); the visible sky is unaffected. */
  skyIblScale: number;
  exposure: number;
  bloom: boolean;
  coverage: number;
  wind: [number, number];
  scattering: number;
  absorption: number;
  layers: [CloudLayerInput, CloudLayerInput, CloudLayerInput];
  /** Per-layer switch; a disabled layer is sent with density 0, which the
   * engine skips entirely (no march, no light, no shadow cost). */
  layerEnabled: [boolean, boolean, boolean];
  /** World metres per repeat of the base shape / erosion detail noise. */
  shapeScale: number;
  detailScale: number;
  /** View-ray density step / in-scattering light step multipliers. */
  marchStepScale: number;
  marchLightScale: number;
  /** Cloud grid divisor: internal resolution / 4 (fast) … / 2 (sharp). */
  viewDivisor: 1 | 2 | 3 | 4;
  /** Temporal interleave: 2 = 2x2 (original), 4 = 4x4 (1/16 of the grid per frame). */
  viewPhaseStride: 2 | 4 | 8;
  /** Sky composite filter of the cloud grid. */
  cloudUpsample: "smooth" | "sharp" | "cubic";
  /** Cubic upsample sharpness (0 smooth .. 1 Catmull-Rom). */
  cloudSharpness: number;
  /** View march jitter: off, "spatial" (fixed per pixel), true (per refresh). */
  marchJitter: boolean | "spatial";
  /** Temporal accumulation cap of the cloud grid (engine historySamples). */
  historySamples: number;
  /** How strongly cloud opacity marks pixels reactive for FSR3 (1 = original). */
  cloudReactive: number;
  /** Weather map: procedural clusters + cirrus streaks, or the engine default. */
  weatherMap: "procedural" | "default";
  /** Fraction of the procedural map covered by cumulus groups. */
  clusterCoverage: number;
  cirrusAmount: number;
  /** Procedural map lattices: puff size and cluster spacing (cells per 100 km). */
  puffCells: number;
  clusterCells: number;
  /** Sparse large cells over the puffs (0 = uniform puff size). */
  bigClouds: number;
  /** Cloud lighting (engine): self-shadow steps / distance, sky occlusion. */
  selfShadowSteps: number;
  selfShadowDistance: number;
  skyOcclusion: number;
  /** Noise footprint filter (engine noiseFilter, 0 = original LOD). */
  noiseFilter: number;
  /** Wind-aligned shaping (engine): stretch, shear (m/km), edge warp (m), warp tile (m). */
  shapeStretch: number;
  shapeShear: number;
  warpAmount: number;
  warpScale: number;
  fog: SkyFogPreset;
  /** Camera look direction for the sky view (degrees). */
  view: { azimuth: number; pitch: number };
}

const NO_FOG: SkyFogPreset = { enabled: false, visibilityKm: 80, baseHeight: 0, falloff: 0.004, g: 0.5 };

/** Merge a partial look over a preset; cloud layers merge per index. */
export type SkyLook = Partial<Omit<SkyPreset, "layers" | "fog" | "view">> & {
  layers?: Partial<CloudLayerInput>[];
  fog?: Partial<SkyFogPreset>;
  view?: Partial<SkyPreset["view"]>;
};
export function mergeLook(base: SkyPreset, look: SkyLook): SkyPreset {
  const layers = base.layers.map((layer, i) => ({ ...layer, ...(look.layers?.[i] ?? {}) })) as SkyPreset["layers"];
  return { ...base, ...look, layers, fog: { ...base.fog, ...look.fog }, view: { ...base.view, ...look.view } };
}

const SKY_PRESETS_BASE = {
  day: {
    label: "晴空积云",
    reference: "淡蓝天空 + 地平线零散扁平积云 + 高空拉丝卷云（参考视频白天段）",
    // Towering cumulus (r3-07, chosen 2026-11-24): few large flat-based
    // cells with cauliflower tops, sun from the side at 35°. Detail pass:
    // 1100 m erosion (600 m shimmered: +20% flicker) + 9 km shape cells,
    // denser edges, darker undersides; 3 shadow steps / step 0.8 (-14% cost).
    // Noise footprint filter 1 keeps sub-pixel detail from aliasing far away.
    //
    // undersides (sky occlusion, less sky IBL); sun 1.4 keeps the ground.
    azimuth: 120,
    elevation: 35,
    strength: 1.4,
    tint: "#ffffff",
    skyScale: 1,
    skyIblScale: 0.55,
    exposure: 9,
    bloom: false,
    coverage: 0.5,
    wind: [12, 4],
    scattering: 1,
    absorption: 0,
    shapeScale: 9000,
    detailScale: 1100,
    marchStepScale: 0.8,
    marchLightScale: 1.6,
    // Temporal super-resolution (2026-11-24): full internal-resolution cloud
    // history with an 8x8 interleave (1/64 of the pixels traced per frame, the
    // same rays as the former 1/2 grid with 4x4). Fine detail +56%.
    viewDivisor: 1,
    viewPhaseStride: 8,
    // Catmull-Rom: with reactive 0 it is the sharpest and also the steadiest.
    cloudUpsample: "sharp",
    weatherMap: "procedural",
    clusterCoverage: 0.85,
    cirrusAmount: 0.3,
    puffCells: 28,
    clusterCells: 6,
    bigClouds: 0.85,
    selfShadowSteps: 3,
    selfShadowDistance: 900,
    skyOcclusion: 0.08,
    noiseFilter: 1,
    cloudSharpness: 0.5,
    // Quality pass (2026-11-24): a new march offset per refresh, accumulated
    // over up to 15 refreshes, removes wood grain without the fixed dither
    // pattern; FSR3 accumulates clouds (reactive 0) since the cloud grid has
    // its own temporal reconstruction, so Catmull-Rom stays sharp and stable.
    marchJitter: true,
    historySamples: 31,
    cloudReactive: 0,
    shapeStretch: 1.2,
    shapeShear: 150,
    warpAmount: 300,
    warpScale: 7000,
    layerEnabled: [true, true, true],
    layers: [
      // Cumulus model: flat bases, rounded tops, coverage-driven cell height.
      cloudLayer(1500, 2600, 0.22, 1, {
        type: "cumulus",
        weatherExponent: 1,
        filterWidth: 0.4,
        baseSharpness: 0.06,
        heightVariation: 0.75,
        topRoundness: 3,
        heightBias: 0.35
      }),
      cloudLayer(5500, 1200, 0, 0.6),
      // Thin high cloud, tuned in the panel (2026-11-24).
      cloudLayer(8500, 400, 0.008, 0.13, {
        shape: 0.41,
        weatherExponent: 0.7,
        heightBias: 0.35,
        filterWidth: 0.44,
        profile: [0.14, -1.45, -1.33, 0.38],
        // Own noise = the shared values it was tuned with, so the low-layer
        // cumulus tuning (9 km / 600 m, little stretch) does not change it.
        noise: { shapeScale: 18000, detailScale: 1800, shapeStretch: 2.5, shapeShear: 600, warpAmount: 900, warpScale: 7000 }
      })
    ],
    fog: { enabled: false, visibilityKm: 60, baseHeight: 0, falloff: 0.003, g: 0.6 },
    view: { azimuth: 215, pitch: 14 }
  },
  dusk: {
    label: "粉霞黄昏",
    reference: "低太阳 + 粉紫天空 + 金边积云",
    azimuth: 200,
    elevation: 3.5,
    strength: 0.85,
    tint: "#ffffff",
    skyScale: 1.15,
    skyIblScale: 1,
    exposure: 14,
    bloom: true,
    coverage: 0.36,
    wind: [10, 3],
    scattering: 1,
    absorption: 0,
    shapeScale: 20000,
    detailScale: 2500,
    // Density step 0.7 removes the wood-grain slice banding (+~0.3 ms);
    // lighting keeps the original step and is reused between density cells.
    marchStepScale: 0.7,
    marchLightScale: 1,
    viewDivisor: 4,
    viewPhaseStride: 2,
    cloudUpsample: "smooth",
    weatherMap: "default",
    clusterCoverage: 0.3,
    cirrusAmount: 0.6,
    puffCells: 32,
    clusterCells: 4,
    bigClouds: 0,
    selfShadowSteps: 2,
    selfShadowDistance: 1200,
    skyOcclusion: 0,
    noiseFilter: 0,
    cloudSharpness: 0.5,
    marchJitter: false,
    historySamples: 3,
    cloudReactive: 1,
    shapeStretch: 1,
    shapeShear: 0,
    warpAmount: 0,
    warpScale: 8000,
    layerEnabled: [true, true, true],
    layers: [
      cloudLayer(1800, 1200, 0.018, 0.9, { weatherExponent: 1.4 }),
      cloudLayer(6200, 1000, 0.007, 0.7),
      cloudLayer(10200, 600, 0.004, 0.3, { shape: 0.4 })
    ],
    fog: { enabled: true, visibilityKm: 40, baseHeight: 0, falloff: 0.005, g: 0.6 },
    view: { azimuth: 200, pitch: 10 }
  },
  sunset: {
    label: "橙色日落",
    reference: "贴地平线太阳 + 橙色天空 + 层状薄云",
    azimuth: 200,
    elevation: 0.8,
    strength: 0.8,
    tint: "#ffffff",
    skyScale: 1.2,
    skyIblScale: 1,
    exposure: 16,
    bloom: true,
    coverage: 0.3,
    wind: [8, 2],
    scattering: 1,
    absorption: 0,
    shapeScale: 20000,
    detailScale: 2500,
    // Density step 0.7 removes the wood-grain slice banding (+~0.3 ms);
    // lighting keeps the original step and is reused between density cells.
    marchStepScale: 0.7,
    marchLightScale: 1,
    viewDivisor: 4,
    viewPhaseStride: 2,
    cloudUpsample: "smooth",
    weatherMap: "default",
    clusterCoverage: 0.3,
    cirrusAmount: 0.6,
    puffCells: 32,
    clusterCells: 4,
    bigClouds: 0,
    selfShadowSteps: 2,
    selfShadowDistance: 1200,
    skyOcclusion: 0,
    noiseFilter: 0,
    cloudSharpness: 0.5,
    marchJitter: false,
    historySamples: 3,
    cloudReactive: 1,
    shapeStretch: 1,
    shapeShear: 0,
    warpAmount: 0,
    warpScale: 8000,
    layerEnabled: [true, true, true],
    layers: [
      cloudLayer(2000, 800, 0.002, 0.6),
      cloudLayer(6500, 900, 0.009, 0.4, { shape: 0.5, weatherExponent: 1 }),
      cloudLayer(10500, 600, 0.006, 0.3, { shape: 0.3 })
    ],
    fog: { enabled: true, visibilityKm: 25, baseHeight: 0, falloff: 0.006, g: 0.7 },
    view: { azimuth: 200, pitch: 7 }
  },
  moon: {
    label: "月夜（占位）",
    reference: "暂用低亮度冷色主光代替月光；月面、星空需要引擎支持",
    azimuth: 160,
    elevation: 28,
    strength: 0.04,
    tint: "#c4d4ff",
    skyScale: 0.6,
    skyIblScale: 1,
    exposure: 60,
    bloom: true,
    coverage: 0.35,
    wind: [6, 2],
    scattering: 1,
    absorption: 0,
    shapeScale: 20000,
    detailScale: 2500,
    // Density step 0.7 removes the wood-grain slice banding (+~0.3 ms);
    // lighting keeps the original step and is reused between density cells.
    marchStepScale: 0.7,
    marchLightScale: 1,
    viewDivisor: 4,
    viewPhaseStride: 2,
    cloudUpsample: "smooth",
    weatherMap: "default",
    clusterCoverage: 0.3,
    cirrusAmount: 0.6,
    puffCells: 32,
    clusterCells: 4,
    bigClouds: 0,
    selfShadowSteps: 2,
    selfShadowDistance: 1200,
    skyOcclusion: 0,
    noiseFilter: 0,
    cloudSharpness: 0.5,
    marchJitter: false,
    historySamples: 3,
    cloudReactive: 1,
    shapeStretch: 1,
    shapeShear: 0,
    warpAmount: 0,
    warpScale: 8000,
    layerEnabled: [true, true, true],
    layers: [
      cloudLayer(2200, 1000, 0.006, 0.7),
      cloudLayer(7000, 1200, 0.004, 0.5),
      cloudLayer(10500, 450, 0.001, 0.2)
    ],
    fog: { ...NO_FOG, enabled: true, visibilityKm: 35, falloff: 0.006 },
    view: { azimuth: 160, pitch: 18 }
  }
} satisfies Record<Exclude<SkyPresetId, "cirrus">, SkyPreset>;

/** Only the thin high cloud layer: day sky with layers 1 and 2 switched off. */
const CIRRUS_ONLY: SkyPreset = {
  ...SKY_PRESETS_BASE.day,
  label: "高空薄云",
  reference: "只保留第 3 层高空薄云，低层和中层关闭",
  layerEnabled: [false, false, true],
  // Everything layer 3 was tuned under (day preset before the cumulus pass):
  // march, shadow, upsample and weather-map settings, plus the lighting.
  marchStepScale: 0.7,
  marchLightScale: 1,
  selfShadowSteps: 2,
  selfShadowDistance: 1200,
  cloudUpsample: "sharp",
  noiseFilter: 0,
  marchJitter: true,
  historySamples: 31,
  cloudReactive: 0,
  clusterCoverage: 0.45,
  puffCells: 32,
  clusterCells: 4,
  bigClouds: 0,
  azimuth: 215,
  elevation: 28,
  strength: 1,
  skyScale: 2.7,
  skyIblScale: 0.8,
  exposure: 5.5,
  skyOcclusion: 0
};

export const SKY_PRESETS: Record<SkyPresetId, SkyPreset> = {
  day: SKY_PRESETS_BASE.day,
  cirrus: CIRRUS_ONLY,
  dusk: SKY_PRESETS_BASE.dusk,
  sunset: SKY_PRESETS_BASE.sunset,
  moon: SKY_PRESETS_BASE.moon
};

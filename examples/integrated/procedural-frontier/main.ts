/**
 * Procedural Frontier · 方案 A+B 混合 AAA 林地工业前哨站与高山针叶林
 *
 * True AAA Hybrid Pipeline (Scheme A Compact Instanced Photogrammetry + Scheme B Procedural Ecology):
 * - Offline Cook (`npm --prefix examples run prepare:procedural-frontier`):
 *   2.44 GiB raw Poly Haven CC0 studio photogrammetry (modular brick factory facade, fire escape,
 *   gantry crane, chainlink fence, utility poles, vehicles, machinery, alpine firs, mossy cliffs &
 *   boulders, 3D ferns/moss/bark) -> Blender 5.2 instanced assembly -> native EEngine `OEGPACK V5`
 *   Virtual Geometry + Resident BC7/BC5 + SVT terrain + 6 whole-tree `8×8 @ 128px` 64-ray AO
 *   Octahedral Impostors + Channel-B 3D PBR GroundCover pack.
 * - Live Runtime:
 *   - 4K/2K SVT macro terrain + 3×2K BC7/BC5 height-blended detail splat via Native `AppearanceGraph`
 *   - Lockstep `ImpostorProxyFollower` across 800+ instanced photogrammetry alpine firs
 *   - Dense 5-segment curved meadow grass + 8 real scanned 3D PBR understory layers with live browser
 *     ecological re-scatter
 *   - Physically motivated local `SpotLight` / `PointLight` fixtures at exact Blender-exported anchors
 *   - Full EEngine AAA Stack: Surface Cache GI, XeGTAO, SSSR, VSM, Bend Contact Shadows, Hillaire
 *     atmosphere, 64³ clouds, Godot 4 Froxel mist & light shafts, W7 surface wetness/puddles/snow, AgX
 */

import {
  AppearanceGraphBuilder,
  AppearanceMaterialDefinition,
  applyTerrainAppearanceMaterial,
  type CookedModelImpostorBinding,
  type CoverageMipLevel,
  DrawSide,
  FirstPersonControls,
  GroundCoverLayer,
  type GroundCoverMeshPrototype,
  GroundCoverSurface,
  OrbitControls,
  PerspectiveCamera,
  PointLight,
  type PostProcessSettingsUpdate,
  type PrebakedOctahedralImpostorLayer,
  type RenderDebugView,
  Renderer,
  Scene,
  snapshotAppearanceTexture,
  SpotLight,
  type StandardMaterial,
  WEATHER_AUTO_EXPOSURE_SETTINGS,
  type WeatherPhysicalOverrides,
  type WeatherPresetId
} from "../../../engine/src/index.ts";
import { loadAssetRelease } from "../../../engine/src/loaders/loadAssetRelease.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import { loadCookedScene } from "../../lib/cooked-scene.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import { createPerformanceCapture } from "../../shared/performance-capture.ts";
import type { WeatherPanelController } from "../../shared/weather-controls.ts";
import { computeFrontierGroundCoverDensityRgba } from "./frontier-world.mjs";

type ViewpointId =
  | "hero-outpost"
  | "mirror-lake-pier"
  | "lake-panorama"
  | "stone-bastion"
  | "maple-lodge"
  | "creek-bridge"
  | "wet-apron"
  | "aerial-valley";
type FrontierWeatherId =
  | "morningMist"
  | "fairCumulus"
  | "goldenDusk"
  | "lightRain"
  | "storm"
  | "moonlitNight"
  | "blizzard";
type FrontierQualityTier = "balanced" | "ultra";
type FrontierLightMode = "auto" | "on" | "off";
type NavMode = "orbit" | "walk";
type GroundCoverGroupKey = "meadow" | "fern" | "moss" | "litter";

interface ViewpointSpec {
  readonly id: ViewpointId;
  readonly label: string;
  readonly eye: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fov: number;
}

interface LightAnchorSpec {
  readonly id: string;
  readonly type: "spot" | "point";
  readonly pos: readonly [number, number, number];
  readonly target?: readonly [number, number, number];
  readonly color: readonly [number, number, number];
  readonly intensity: number;
  readonly range: number;
  readonly angleDeg?: number;
  readonly castShadow?: boolean;
}

interface FrontierOfflineMeta {
  readonly schema: string;
  readonly seed: number;
  readonly releaseId: string;
  readonly foliageMaterialIndices: readonly number[];
  readonly foliageMaterialSpecs?: Readonly<
    Record<
      string,
      {
        readonly sssColor: readonly [number, number, number];
        readonly sssWeight: number;
        readonly windStrength: number;
        readonly windFlutter: number;
      }
    >
  >;
  readonly firMaterialIndices?: readonly number[];
  readonly glassMaterialIndices?: readonly number[];
  readonly terrainMaterialIndices?: {
    readonly main?: number;
    readonly detailMeadow?: number;
    readonly detailForest?: number;
    readonly detailTrail?: number;
    readonly detailCliff?: number;
    readonly vistaMountains?: number;
    readonly mirrorLakeWater?: number;
  };
  readonly impostorByModel: Readonly<Record<string, CookedModelImpostorBinding>>;
  readonly terrainDetailMeans?: {
    readonly meadow: readonly [number, number, number];
    readonly forest: readonly [number, number, number];
    readonly trail: readonly [number, number, number];
  };
  readonly lightAnchors: readonly LightAnchorSpec[];
  readonly viewpoints: readonly ViewpointSpec[];
  readonly stats: {
    readonly worldSizeMeters: number;
    readonly terrainGridRes: number;
    readonly models: number;
    readonly placements: number;
    readonly impostorSpecies: number;
    readonly groundCoverMeshes: number;
    readonly totalUniqueTriangles: number;
    readonly trees: number;
    readonly shrubs: number;
    readonly boulders: number;
    readonly shoreRocks?: number;
    readonly cliffs: number;
    readonly deadwood: number;
    readonly rawSourceMiB: number;
    readonly cookedReleaseMiB: number;
    readonly compressionRatio: number;
  };
}

interface PrebakedImpostorAtlasMeta {
  readonly schema?: string;
  readonly encoding?: "webp-opaque-rgb" | "raw";
  readonly gridSize: number;
  readonly cellSize: number;
  readonly atlasSize: number;
  readonly layers: readonly {
    readonly layerIndex: number;
    readonly name: string;
    readonly center: readonly [number, number, number];
    readonly radius: number;
    readonly alphaCutoff: number;
    readonly subsurfaceColor: readonly [number, number, number];
    readonly subsurfaceWeight: number;
    readonly subsurfacePower: number;
    readonly subsurfaceThickness: number;
    readonly depthScale: number;
    readonly albedoRgbOffset?: number;
    readonly albedoRgbBytes?: number;
    readonly normalRgbOffset?: number;
    readonly normalRgbBytes?: number;
    readonly ormRgbOffset?: number;
    readonly ormRgbBytes?: number;
    readonly canopyVisRgbOffset?: number;
    readonly canopyVisRgbBytes?: number;
    readonly alphaPack1Offset?: number;
    readonly alphaPack1Bytes?: number;
    readonly alphaPack2Offset?: number;
    readonly alphaPack2Bytes?: number;
    readonly canopyVolumeOffset?: number;
    readonly canopyVolumeBytes?: number;
    readonly planeBytes: number;
  }[];
}

interface BakedGroundCoverTextureSetMeta {
  readonly width: number;
  readonly height: number;
  readonly alphaCutoff: number;
  readonly albedoOffset: number;
  readonly albedoBytes: number;
  readonly alphaOffset: number | null;
  readonly alphaBytes: number;
  readonly normalOffset: number | null;
  readonly normalBytes: number;
}

interface BakedGroundCoverMeta {
  readonly schema?: string;
  readonly geomGzipOffset: number;
  readonly geomGzipBytes: number;
  readonly terrain: {
    readonly originX: number;
    readonly originZ: number;
    readonly sizeX: number;
    readonly sizeZ: number;
    readonly gridRes: number;
    readonly minHeight: number;
    readonly maxHeight: number;
    readonly heightOffset: number;
    readonly heightBytes: number;
    readonly densityWidth: number;
    readonly densityHeight: number;
    readonly densityOffset: number;
    readonly densityBytes: number;
    readonly albedoWidth: number;
    readonly albedoHeight: number;
    readonly albedoWebpOffset: number;
    readonly albedoWebpBytes: number;
    readonly liveRegionsOffset: number;
    readonly liveRegionsBytes: number;
    readonly liveRoadOffset: number;
    readonly liveRoadBytes: number;
    readonly liveCreekOffset: number;
    readonly liveCreekBytes: number;
    readonly livePadOffset: number;
    readonly livePadBytes: number;
  };
  readonly textureSets: readonly BakedGroundCoverTextureSetMeta[];
  readonly meshes: readonly {
    readonly key: string;
    readonly name: string;
    readonly alphaCutoff: number;
    readonly textureSetIndex: number;
    readonly posOffset: number;
    readonly posBytes: number;
    readonly normOffset: number;
    readonly normBytes: number;
    readonly uvOffset: number;
    readonly uvBytes: number;
    readonly idxOffset: number;
    readonly idxBytes: number;
  }[];
}

interface WeatherMeta {
  readonly id: FrontierWeatherId;
  readonly label: string;
  readonly timeOfDay: number;
  readonly sunOverride: {
    readonly sunAzimuthDeg: number;
    readonly sunElevationDeg: number;
    readonly moonAzimuthDeg?: number;
    readonly moonElevationDeg?: number;
  };
  readonly cloudsEnabled: boolean;
  readonly cloudCoverage: number;
  readonly cirrusCoverage: number;
  readonly hazeTurbidity: number;
  readonly fogEnabled: boolean;
  readonly froxelEnabled: boolean;
  readonly fogDensity: number;
  readonly lightShaftsEnabled: boolean;
  readonly precipitationEnabled: boolean;
  readonly precipitationType: "rain" | "snow";
  readonly precipitationIntensity?: number;
  readonly dropletSize?: number;
  readonly streakLength?: number;
  readonly lightningEnabled: boolean;
  readonly lightningFrequency?: number;
  readonly windSpeed: number;
  readonly windDirectionDeg: number;
  readonly wetness: number;
  readonly puddleLevel: number;
  readonly snowAccumulation: number;
  readonly skyIblScale: number;
  readonly sssrEnabled: boolean;
  readonly sssrMaxRoughness: number;
  readonly sssrRoughnessFadeEnd: number;
  readonly sssrStrength: number;
  readonly exposureKey: readonly [keyValue: number, speedUp: number, speedDown: number];
  readonly exteriorLightScale: number;
  readonly interiorLightScale: number;
  readonly overrides: WeatherPhysicalOverrides;
  readonly postProcess: PostProcessSettingsUpdate;
}

const FRONTIER_WEATHERS: Readonly<Record<FrontierWeatherId, WeatherMeta>> = {
  fairCumulus: {
    id: "fairCumulus",
    label: "1 · 太平洋西北黄金斜阳（默认）",
    timeOfDay: 15.8,
    // 3/4 Rembrandt cross-key clearing the 1km Cascade alpine skyline: dramatic granite shadows & live Mirror Lake SSSR!
    sunOverride: { sunAzimuthDeg: 298, sunElevationDeg: 28.0 },
    cloudsEnabled: true,
    cloudCoverage: 0.44,
    cirrusCoverage: 0.36,
    hazeTurbidity: 1.18,
    fogEnabled: true,
    froxelEnabled: false,
    fogDensity: 0.26,
    lightShaftsEnabled: false,
    precipitationEnabled: false,
    precipitationType: "rain",
    lightningEnabled: false,
    windSpeed: 4.5,
    windDirectionDeg: 48,
    wetness: 0.08,
    puddleLevel: 0.0,
    snowAccumulation: 0.0,
    skyIblScale: 0.82,
    sssrEnabled: true,
    sssrMaxRoughness: 0.22,
    sssrRoughnessFadeEnd: 0.16,
    sssrStrength: 0.94,
    exposureKey: [0.28, 2.2, 2.8],
    exteriorLightScale: 0.18,
    interiorLightScale: 0.35,
    overrides: {
      sunStrength: 3.65,
      skyLuminanceScale: 1.85,
      fog: {
        startDistance: 48,
        baseHeight: 14,
        heightFalloff: 0.014,
        secondDensity: 0.24,
        froxelMaxDistance: 620,
        shadows: false,
        localLighting: false,
        noiseStrength: 0.05,
        skyContribution: 0.92,
        g: 0.62,
        inscatterColor: [0.92, 0.90, 0.84]
      }
    },
    postProcess: {
      colorGrading: {
        toneMapping: "engine",
        exposureOffsetEv: 0.0,
        temperature: 0.03,
        tint: 0.0,
        contrast: 1.05,
        vibrance: 1.02,
        saturation: 0.96,
        shadows: [0.94, 0.98, 1.05],
        midtones: [1.0, 1.0, 1.0],
        highlights: [1.04, 1.01, 0.95]
      },
      bloom: {
        enabled: true,
        mode: "scatter",
        intensity: 0.24,
        threshold: 2.0,
        knee: 0.84,
        radius: 0.62,
        maxLuminanceCap: 6.5
      },
      localExposure: {
        enabled: true,
        highlightContrast: 0.84,
        shadowContrast: 0.82,
        detailStrength: 1.14
      },
      filmFinish: {
        rcasSharpness: 0.10,
        vignetteIntensity: 0.16,
        dithering: true
      }
    }
  },
  morningMist: {
    id: "morningMist",
    label: "2 · 破晓林海金雾与圣光",
    timeOfDay: 7.35,
    // Golden dawn sun clearing the 1km NE eroded mountain ridges (+3 deg margin) -> crisp godrays & glowing lake mist!
    sunOverride: { sunAzimuthDeg: 142, sunElevationDeg: 23.5 },
    cloudsEnabled: true,
    cloudCoverage: 0.44,
    cirrusCoverage: 0.42,
    hazeTurbidity: 1.45,
    fogEnabled: true,
    froxelEnabled: true,
    fogDensity: 1.05,
    lightShaftsEnabled: true,
    precipitationEnabled: false,
    precipitationType: "rain",
    lightningEnabled: false,
    windSpeed: 4.0,
    windDirectionDeg: 36,
    wetness: 0.44,
    puddleLevel: 0.08,
    snowAccumulation: 0.0,
    skyIblScale: 0.74,
    sssrEnabled: true,
    sssrMaxRoughness: 0.46,
    sssrRoughnessFadeEnd: 0.38,
    sssrStrength: 0.84,
    exposureKey: [0.27, 2.2, 2.8],
    exteriorLightScale: 0.18,
    interiorLightScale: 0.75,
    overrides: {
      sunStrength: 3.70,
      skyLuminanceScale: 1.75,
      fog: {
        startDistance: 12,
        baseHeight: 20,
        heightFalloff: 0.036,
        secondBaseHeight: 4.8,
        secondHeightFalloff: 0.16,
        secondDensity: 0.55,
        froxelMaxDistance: 180,
        shadows: true,
        localLighting: false,
        noiseStrength: 0.24,
        noiseScale: 0.024,
        skyContribution: 0.85,
        g: 0.70,
        inscatterColor: [1.0, 0.86, 0.62],
        inscatterExponent: 5.0
      },
      lightShafts: {
        intensity: 0.34,
        decay: 0.95,
        density: 0.84
      }
    },
    postProcess: {
      colorGrading: {
        toneMapping: "engine",
        exposureOffsetEv: 0.0,
        temperature: 0.07,
        tint: 0.0,
        contrast: 1.05,
        vibrance: 1.08,
        saturation: 1.02,
        shadows: [0.92, 0.97, 1.07],
        midtones: [1.0, 1.0, 1.0],
        highlights: [1.06, 1.00, 0.90]
      },
      bloom: {
        enabled: true,
        mode: "scatter",
        intensity: 0.32,
        threshold: 1.55,
        knee: 0.82,
        radius: 0.70,
        maxLuminanceCap: 7.0
      },
      localExposure: {
        enabled: true,
        highlightContrast: 0.82,
        shadowContrast: 0.82,
        detailStrength: 1.12
      },
      filmFinish: {
        rcasSharpness: 0.10,
        vignetteIntensity: 0.18,
        dithering: true
      }
    }
  },
  goldenDusk: {
    id: "goldenDusk",
    label: "3 · 血色余晖暮光前哨",
    timeOfDay: 17.35,
    // Low pre-sunset molten gold clearing the 1km West valley ridges + warm pier lanterns & outpost practicals reflecting in Mirror Lake!
    sunOverride: { sunAzimuthDeg: 254, sunElevationDeg: 22.5 },
    cloudsEnabled: true,
    cloudCoverage: 0.54,
    cirrusCoverage: 0.48,
    hazeTurbidity: 1.65,
    fogEnabled: true,
    froxelEnabled: true,
    fogDensity: 1.0,
    lightShaftsEnabled: true,
    precipitationEnabled: false,
    precipitationType: "rain",
    lightningEnabled: false,
    windSpeed: 5.0,
    windDirectionDeg: 55,
    wetness: 0.20,
    puddleLevel: 0.02,
    snowAccumulation: 0.0,
    skyIblScale: 0.74,
    sssrEnabled: true,
    sssrMaxRoughness: 0.36,
    sssrRoughnessFadeEnd: 0.28,
    sssrStrength: 0.78,
    exposureKey: [0.25, 2.2, 2.8],
    exteriorLightScale: 0.54,
    interiorLightScale: 1.15,
    overrides: {
      sunStrength: 3.25,
      skyLuminanceScale: 1.95,
      fog: {
        startDistance: 12,
        baseHeight: 22,
        heightFalloff: 0.032,
        secondBaseHeight: 5.0,
        secondHeightFalloff: 0.14,
        secondDensity: 0.65,
        froxelMaxDistance: 165,
        shadows: true,
        localLighting: true,
        noiseStrength: 0.20,
        skyContribution: 0.78,
        g: 0.72,
        inscatterColor: [1.0, 0.68, 0.38],
        inscatterExponent: 5.5
      },
      lightShafts: {
        intensity: 0.34,
        decay: 0.95,
        density: 0.84
      }
    },
    postProcess: {
      colorGrading: {
        toneMapping: "engine",
        exposureOffsetEv: 0.0,
        temperature: 0.08,
        tint: 0.02,
        contrast: 1.06,
        vibrance: 1.04,
        saturation: 0.98,
        shadows: [0.94, 0.95, 1.06],
        midtones: [1.0, 0.99, 0.98],
        highlights: [1.06, 0.99, 0.90]
      },
      bloom: {
        enabled: true,
        mode: "scatter",
        intensity: 0.32,
        threshold: 1.45,
        knee: 0.80,
        radius: 0.70,
        maxLuminanceCap: 7.5
      },
      localExposure: {
        enabled: true,
        highlightContrast: 0.82,
        shadowContrast: 0.78,
        detailStrength: 1.12
      },
      filmFinish: {
        rcasSharpness: 0.10,
        vignetteIntensity: 0.22,
        dithering: true
      }
    }
  },
  lightRain: {
    id: "lightRain",
    label: "4 · 西雅图阴雨与镜面停机坪",
    timeOfDay: 14.2,
    // Suppress direct sun to 9% and raise overcast sky dome so wet puddles & SSSR mirror reflections shine without fake hard sunny shadows
    sunOverride: { sunAzimuthDeg: 275, sunElevationDeg: 44.0 },
    cloudsEnabled: true,
    cloudCoverage: 0.88,
    cirrusCoverage: 0.55,
    hazeTurbidity: 3.2,
    fogEnabled: true,
    froxelEnabled: false,
    fogDensity: 1.15,
    lightShaftsEnabled: false,
    precipitationEnabled: true,
    precipitationType: "rain",
    precipitationIntensity: 0.68,
    dropletSize: 0.88,
    streakLength: 1.02,
    lightningEnabled: false,
    windSpeed: 7.8,
    windDirectionDeg: 95,
    wetness: 0.94,
    puddleLevel: 0.58,
    snowAccumulation: 0.0,
    skyIblScale: 1.04,
    sssrEnabled: true,
    sssrMaxRoughness: 0.58,
    sssrRoughnessFadeEnd: 0.50,
    sssrStrength: 0.96,
    exposureKey: [0.26, 2.2, 2.8],
    exteriorLightScale: 0.24,
    interiorLightScale: 1.10,
    overrides: {
      sunStrength: 0.09,
      skyLuminanceScale: 13.5,
      fog: {
        startDistance: 10,
        baseHeight: 20,
        heightFalloff: 0.030,
        secondBaseHeight: 6.0,
        secondHeightFalloff: 0.10,
        secondDensity: 1.65,
        froxelMaxDistance: 145,
        shadows: false,
        localLighting: false,
        noiseStrength: 0.10,
        skyContribution: 0.90,
        g: 0.45
      },
      surface: {
        rippleIntensity: 0.86
      }
    },
    postProcess: {
      colorGrading: {
        toneMapping: "engine",
        exposureOffsetEv: 0.0,
        temperature: -0.07,
        tint: 0.01,
        contrast: 1.08,
        vibrance: 1.00,
        saturation: 0.94,
        shadows: [0.94, 0.99, 1.04],
        midtones: [0.99, 1.00, 1.01],
        highlights: [0.98, 1.01, 1.02]
      },
      bloom: {
        enabled: true,
        mode: "scatter",
        intensity: 0.26,
        threshold: 1.55,
        knee: 0.80,
        radius: 0.66,
        maxLuminanceCap: 6.5
      },
      localExposure: {
        enabled: true,
        highlightContrast: 0.82,
        shadowContrast: 0.80,
        detailStrength: 1.12
      },
      filmFinish: {
        rcasSharpness: 0.10,
        vignetteIntensity: 0.20,
        dithering: true
      }
    }
  },
  storm: {
    id: "storm",
    label: "5 · 雷暴暗夜与探照光锥",
    timeOfDay: 21.2,
    // Alan Wake 2 storm night: pouring rain + lightning + Froxel localLighting volumetric searchlight cones
    sunOverride: { sunAzimuthDeg: 295, sunElevationDeg: -3.5 },
    cloudsEnabled: true,
    cloudCoverage: 0.92,
    cirrusCoverage: 0.50,
    hazeTurbidity: 2.8,
    fogEnabled: true,
    froxelEnabled: true,
    fogDensity: 1.85,
    lightShaftsEnabled: false,
    precipitationEnabled: true,
    precipitationType: "rain",
    precipitationIntensity: 0.92,
    dropletSize: 0.96,
    streakLength: 1.18,
    lightningEnabled: true,
    lightningFrequency: 0.55,
    windSpeed: 11.5,
    windDirectionDeg: 108,
    wetness: 1.0,
    puddleLevel: 0.88,
    snowAccumulation: 0.0,
    skyIblScale: 0.50,
    sssrEnabled: true,
    sssrMaxRoughness: 0.58,
    sssrRoughnessFadeEnd: 0.50,
    sssrStrength: 1.0,
    exposureKey: [0.22, 2.2, 2.8],
    exteriorLightScale: 1.05,
    interiorLightScale: 1.35,
    overrides: {
      sunStrength: 0.05,
      skyLuminanceScale: 1.05,
      fog: {
        startDistance: 4.5,
        baseHeight: 16,
        heightFalloff: 0.045,
        secondBaseHeight: 5.5,
        secondHeightFalloff: 0.18,
        secondDensity: 2.35,
        froxelMaxDistance: 105,
        shadows: false,
        localLighting: true,
        noiseStrength: 0.16,
        noiseScale: 0.030,
        skyContribution: 0.10,
        g: 0.60
      },
      surface: {
        rippleIntensity: 1.0
      }
    },
    postProcess: {
      colorGrading: {
        toneMapping: "engine",
        exposureOffsetEv: 0.0,
        temperature: -0.09,
        tint: 0.0,
        contrast: 1.09,
        vibrance: 1.06,
        saturation: 1.00,
        shadows: [0.90, 0.97, 1.08],
        midtones: [0.98, 1.0, 1.02],
        highlights: [1.04, 1.00, 0.95]
      },
      bloom: {
        enabled: true,
        mode: "scatter",
        intensity: 0.38,
        threshold: 1.30,
        knee: 0.78,
        radius: 0.76,
        maxLuminanceCap: 8.0
      },
      localExposure: {
        enabled: true,
        highlightContrast: 0.80,
        shadowContrast: 0.80,
        detailStrength: 1.12
      },
      filmFinish: {
        rcasSharpness: 0.10,
        vignetteIntensity: 0.26,
        dithering: true
      }
    }
  },
  moonlitNight: {
    id: "moonlitNight",
    label: "6 · 蓝调月夜警戒哨站",
    timeOfDay: 22.4,
    // Deep steel-blue twilight + lunar rim over firs + Froxel volumetric warm-amber vs cool-searchlight cones
    sunOverride: { sunAzimuthDeg: 310, sunElevationDeg: -3.2, moonAzimuthDeg: 135, moonElevationDeg: 28 },
    cloudsEnabled: true,
    cloudCoverage: 0.26,
    cirrusCoverage: 0.22,
    hazeTurbidity: 1.25,
    fogEnabled: true,
    froxelEnabled: true,
    fogDensity: 1.75,
    lightShaftsEnabled: false,
    precipitationEnabled: false,
    precipitationType: "rain",
    lightningEnabled: false,
    windSpeed: 3.8,
    windDirectionDeg: 52,
    wetness: 0.26,
    puddleLevel: 0.06,
    snowAccumulation: 0.0,
    skyIblScale: 0.68,
    sssrEnabled: true,
    sssrMaxRoughness: 0.42,
    sssrRoughnessFadeEnd: 0.34,
    sssrStrength: 0.82,
    exposureKey: [0.22, 2.2, 2.8],
    exteriorLightScale: 0.90,
    interiorLightScale: 1.40,
    overrides: {
      sunStrength: 0.44,
      skyLuminanceScale: 1.02,
      fog: {
        startDistance: 5.0,
        baseHeight: 18,
        heightFalloff: 0.040,
        secondBaseHeight: 5.5,
        secondHeightFalloff: 0.19,
        secondDensity: 2.05,
        froxelMaxDistance: 110,
        shadows: false,
        localLighting: true,
        noiseStrength: 0.14,
        noiseScale: 0.028,
        skyContribution: 0.12,
        g: 0.58
      }
    },
    postProcess: {
      colorGrading: {
        toneMapping: "engine",
        exposureOffsetEv: 0.0,
        temperature: -0.07,
        tint: 0.0,
        contrast: 1.07,
        vibrance: 1.08,
        saturation: 1.02,
        shadows: [0.89, 0.96, 1.10],
        midtones: [0.98, 1.0, 1.02],
        highlights: [1.06, 1.00, 0.92]
      },
      bloom: {
        enabled: true,
        mode: "scatter",
        intensity: 0.38,
        threshold: 1.35,
        knee: 0.78,
        radius: 0.76,
        maxLuminanceCap: 8.0
      },
      localExposure: {
        enabled: true,
        highlightContrast: 0.80,
        shadowContrast: 0.80,
        detailStrength: 1.12
      },
      filmFinish: {
        rcasSharpness: 0.10,
        vignetteIntensity: 0.26,
        dithering: true
      }
    }
  },
  blizzard: {
    id: "blizzard",
    label: "7 · 育空暴雪暖灯庇护所",
    timeOfDay: 13.8,
    // Arctic diffused snow sky + heavy drifting snow + warm 2500K outpost lights creating ice-vs-fire shelter storytelling
    sunOverride: { sunAzimuthDeg: 270, sunElevationDeg: 24.0 },
    cloudsEnabled: true,
    cloudCoverage: 0.92,
    cirrusCoverage: 0.60,
    hazeTurbidity: 2.6,
    fogEnabled: true,
    froxelEnabled: true,
    fogDensity: 1.55,
    lightShaftsEnabled: false,
    precipitationEnabled: true,
    precipitationType: "snow",
    precipitationIntensity: 0.55,
    dropletSize: 0.68,
    streakLength: 0.62,
    lightningEnabled: false,
    windSpeed: 8.5,
    windDirectionDeg: 78,
    wetness: 0.16,
    puddleLevel: 0.0,
    snowAccumulation: 0.90,
    skyIblScale: 1.04,
    sssrEnabled: false,
    sssrMaxRoughness: 0.44,
    sssrRoughnessFadeEnd: 0.36,
    sssrStrength: 0.80,
    exposureKey: [0.25, 2.2, 2.8],
    exteriorLightScale: 0.85,
    interiorLightScale: 1.35,
    overrides: {
      sunStrength: 0.26,
      skyLuminanceScale: 9.5,
      fog: {
        startDistance: 8.0,
        baseHeight: 22,
        heightFalloff: 0.032,
        secondBaseHeight: 6.5,
        secondHeightFalloff: 0.12,
        secondDensity: 1.95,
        froxelMaxDistance: 130,
        shadows: false,
        localLighting: true,
        noiseStrength: 0.16,
        skyContribution: 0.85,
        g: 0.52
      }
    },
    postProcess: {
      colorGrading: {
        toneMapping: "engine",
        exposureOffsetEv: 0.0,
        temperature: -0.10,
        tint: 0.0,
        contrast: 1.06,
        vibrance: 1.04,
        saturation: 0.96,
        shadows: [0.90, 0.97, 1.09],
        midtones: [0.98, 1.00, 1.02],
        highlights: [1.04, 1.01, 0.96]
      },
      bloom: {
        enabled: true,
        mode: "scatter",
        intensity: 0.30,
        threshold: 1.50,
        knee: 0.82,
        radius: 0.68,
        maxLuminanceCap: 7.0
      },
      localExposure: {
        enabled: true,
        highlightContrast: 0.82,
        shadowContrast: 0.82,
        detailStrength: 1.10
      },
      filmFinish: {
        rcasSharpness: 0.10,
        vignetteIntensity: 0.20,
        dithering: true
      }
    }
  }
};

const COOKED_BASE = new URL("/__proc-frontier-cooked/", window.location.origin).href;
const query = new URLSearchParams(window.location.search);

const canvasElement = document.querySelector<HTMLCanvasElement>("#viewport");
if (!canvasElement) throw new Error("Missing #viewport canvas");
const canvas: HTMLCanvasElement = canvasElement;

const scene = new Scene();
const camera = new PerspectiveCamera({
  fovDegrees: 46,
  near: 0.25,
  far: 5500,
  aspect: Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight)
});
const orbit = new OrbitControls(camera, canvas);
const walk = new FirstPersonControls(camera, canvas);
orbit.enabled = false;
orbit.minDistance = 0.6;
orbit.maxDistance = 950;
walk.enabled = true;
walk.movementSpeed = 12.0;
walk.lookSpeed = 0.16;
walk.dampingFactor = 0.35;
walk.enableSpeedWheel = true;

const panel = new ExampleDebugPanel({
  title: "Procedural Frontier",
  subtitle: "方案 A+B 混合 AAA · 摄影测量 + 实时程序化生态"
});
panel.setEnabled(false);

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "cooked",
  scene: () => scene
});

let renderer: Renderer | undefined;
let cooked: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let pacing: ExampleFramePacing | undefined;
let disposeDevTools: (() => void) | undefined;
let weatherPanelCtrl: WeatherPanelController | undefined;

const abort = new AbortController();
const errors: string[] = [];
const foliageMaterials = new Set<StandardMaterial>();
const mountedLights: {
  light: PointLight | SpotLight;
  baseIntensity: number;
  baseShadow: boolean;
  role: "exterior" | "interior";
}[] = [];

const gcGroups: Record<
  GroundCoverGroupKey,
  { layer: GroundCoverLayer; baseCellSize: number; baseMaxDistance: number; baseFadeStart: number }[]
> = {
  meadow: [],
  fern: [],
  moss: [],
  litter: []
};
const gcGroupEnabled: Record<GroundCoverGroupKey, boolean> = {
  meadow: true,
  fern: true,
  moss: true,
  litter: true
};
let gcMasterEnabled = true;

interface LiveBiomeSource {
  readonly originX: number;
  readonly originZ: number;
  readonly sizeX: number;
  readonly sizeZ: number;
  readonly gridRes: number;
  readonly worldHeights: Float32Array;
  readonly terrainAlbedo: Uint8Array;
  readonly albedoWidth: number;
  readonly albedoHeight: number;
  readonly regions: Uint8Array;
  readonly roadMask: Uint8Array;
  readonly creekMask: Uint8Array;
  readonly padMask: Uint8Array;
}

let liveBiomeSource: LiveBiomeSource | null = null;
let frontierMeta: FrontierOfflineMeta | null = null;
let viewpoints: readonly ViewpointSpec[] = [];
let selectedViewpoint: ViewpointId = "hero-outpost";
let selectedWeather: FrontierWeatherId = "fairCumulus";
let activeQualityTier: FrontierQualityTier = "balanced";
let localLightMode: FrontierLightMode = "auto";
let localLightMultiplier = 1.0;
let localLightShadowsEnabled = true;
let navMode: NavMode = "walk";
let weatherPlaying = query.get("play") !== "0";
let liveGrassSeed = 7429;
let liveMeadowDensity = 1.0;
let liveFernDensity = 1.0;
let liveMossDensity = 1.0;
let needleTranslucencyWeight = 0.64;
let gcDistanceScale = 1.0;
let gcDensityScale = 1.0;

let ready = false;
let closed = false;
let failure: string | null = null;
const startedAt = performance.now();
let firstFrameMs: number | null = null;
let bootMs: number | null = null;
let impostorUploadMs = 0;
let groundCoverSetupMs = 0;
let lastRescatterMs = 0;
let bakedImpostorCount = 0;
let terrainSplatApplied = false;
let smoothedFps = 0;
let lastFrameAt = 0;
let statusPre: HTMLPreElement | null = null;

function fail(err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  if (!errors.includes(msg)) errors.push(msg);
  if (!failure) failure = msg;
  console.error("[procedural-frontier]", err);
  loader.fail(err);
  panel.invalidate();
}

async function gunzipSlice(buf: ArrayBuffer, offset: number, bytes: number): Promise<ArrayBuffer> {
  const slice = new Uint8Array(buf, offset, bytes);
  const stream = new Blob([slice]).stream().pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).arrayBuffer();
}

/** Decodes an opaque (A=255) WebP slice to raw RGBA8 without any Canvas 2D alpha premultiplication loss. */
async function decodeOpaqueWebpRgba(
  buf: ArrayBuffer,
  offset: number,
  bytes: number
): Promise<{ readonly width: number; readonly height: number; readonly data: Uint8Array }> {
  const blob = new Blob([new Uint8Array(buf, offset, bytes)], { type: "image/webp" });
  const bmp = await createImageBitmap(blob);
  const width = bmp.width;
  const height = bmp.height;
  const off = new OffscreenCanvas(width, height);
  const ctx = off.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  const imgData = ctx.getImageData(0, 0, width, height);
  bmp.close();
  return {
    width,
    height,
    data: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength)
  };
}

function buildCoverageMipChainFast(
  rgba: Uint8Array,
  width: number,
  height: number,
  alphaCutoff: number,
  maxAlphaBoost = 2.4
): CoverageMipLevel[] {
  const levels: CoverageMipLevel[] = [{ width, height, data: rgba }];
  const cutoff255 = Math.max(1, Math.min(254, Math.round(alphaCutoff * 255)));
  const measureCoverage = (buf: Uint8Array, scale: number): number => {
    const px = buf.length >> 2;
    let covered = 0;
    for (let i = 3; i < buf.length; i += 4) {
      if (Math.min(255, buf[i]! * scale) >= cutoff255) covered++;
    }
    return covered / Math.max(1, px);
  };
  const targetCoverage = alphaCutoff > 0 ? measureCoverage(rgba, 1.0) : 1.0;

  let prevW = width;
  let prevH = height;
  let prev = rgba;
  while (prevW > 1 || prevH > 1) {
    const nextW = Math.max(1, prevW >> 1);
    const nextH = Math.max(1, prevH >> 1);
    const next = new Uint8Array(nextW * nextH * 4);
    for (let y = 0; y < nextH; y++) {
      const sy0 = Math.min(prevH - 1, y * 2);
      const sy1 = Math.min(prevH - 1, sy0 + 1);
      for (let x = 0; x < nextW; x++) {
        const sx0 = Math.min(prevW - 1, x * 2);
        const sx1 = Math.min(prevW - 1, sx0 + 1);
        const o00 = (sy0 * prevW + sx0) * 4;
        const o10 = (sy0 * prevW + sx1) * 4;
        const o01 = (sy1 * prevW + sx0) * 4;
        const o11 = (sy1 * prevW + sx1) * 4;
        const a00 = prev[o00 + 3]!;
        const a10 = prev[o10 + 3]!;
        const a01 = prev[o01 + 3]!;
        const a11 = prev[o11 + 3]!;
        const aSum = a00 + a10 + a01 + a11;
        const dst = (y * nextW + x) * 4;
        if (aSum > 0) {
          const inv = 1 / aSum;
          next[dst] = Math.round((prev[o00]! * a00 + prev[o10]! * a10 + prev[o01]! * a01 + prev[o11]! * a11) * inv);
          next[dst + 1] = Math.round((prev[o00 + 1]! * a00 + prev[o10 + 1]! * a10 + prev[o01 + 1]! * a01 + prev[o11 + 1]! * a11) * inv);
          next[dst + 2] = Math.round((prev[o00 + 2]! * a00 + prev[o10 + 2]! * a10 + prev[o01 + 2]! * a01 + prev[o11 + 2]! * a11) * inv);
        } else {
          next[dst] = (prev[o00]! + prev[o10]! + prev[o01]! + prev[o11]!) >> 2;
          next[dst + 1] = (prev[o00 + 1]! + prev[o10 + 1]! + prev[o01 + 1]! + prev[o11 + 1]!) >> 2;
          next[dst + 2] = (prev[o00 + 2]! + prev[o10 + 2]! + prev[o01 + 2]! + prev[o11 + 2]!) >> 2;
        }
        next[dst + 3] = (aSum + 2) >> 2;
      }
    }
    if (alphaCutoff > 0 && targetCoverage > 0.005 && targetCoverage < 0.995 && nextW >= 4 && nextH >= 4) {
      let lo = 0.65;
      let hi = maxAlphaBoost;
      for (let iter = 0; iter < 6; iter++) {
        const mid = 0.5 * (lo + hi);
        if (measureCoverage(next, mid) < targetCoverage) lo = mid;
        else hi = mid;
      }
      const boost = 0.5 * (lo + hi);
      for (let i = 3; i < next.length; i += 4) {
        next[i] = Math.min(255, Math.round(next[i]! * boost));
      }
    }
    levels.push({ width: nextW, height: nextH, data: next });
    prevW = nextW;
    prevH = nextH;
    prev = next;
  }
  return levels;
}

function buildNormalMipChainFast(rgba: Uint8Array, width: number, height: number): CoverageMipLevel[] {
  const levels: CoverageMipLevel[] = [{ width, height, data: rgba }];
  let prevW = width;
  let prevH = height;
  let prev = rgba;
  while (prevW > 1 || prevH > 1) {
    const nextW = Math.max(1, prevW >> 1);
    const nextH = Math.max(1, prevH >> 1);
    const next = new Uint8Array(nextW * nextH * 4);
    for (let y = 0; y < nextH; y++) {
      const sy0 = Math.min(prevH - 1, y * 2);
      const sy1 = Math.min(prevH - 1, sy0 + 1);
      for (let x = 0; x < nextW; x++) {
        const sx0 = Math.min(prevW - 1, x * 2);
        const sx1 = Math.min(prevW - 1, sx0 + 1);
        const o00 = (sy0 * prevW + sx0) * 4;
        const o10 = (sy0 * prevW + sx1) * 4;
        const o01 = (sy1 * prevW + sx0) * 4;
        const o11 = (sy1 * prevW + sx1) * 4;
        const nx = (prev[o00]! + prev[o10]! + prev[o01]! + prev[o11]!) / 510 - 1;
        const ny = (prev[o00 + 1]! + prev[o10 + 1]! + prev[o01 + 1]! + prev[o11 + 1]!) / 510 - 1;
        const nz = (prev[o00 + 2]! + prev[o10 + 2]! + prev[o01 + 2]! + prev[o11 + 2]!) / 510 - 1;
        const inv = 1 / Math.max(1e-5, Math.hypot(nx, ny, nz));
        const dst = (y * nextW + x) * 4;
        next[dst] = Math.round((nx * inv * 0.5 + 0.5) * 255);
        next[dst + 1] = Math.round((ny * inv * 0.5 + 0.5) * 255);
        next[dst + 2] = Math.round((nz * inv * 0.5 + 0.5) * 255);
        next[dst + 3] = 255;
      }
    }
    levels.push({ width: nextW, height: nextH, data: next });
    prevW = nextW;
    prevH = nextH;
    prev = next;
  }
  return levels;
}

function updateViewportSize(): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.round(window.innerWidth * dpr));
  const h = Math.max(1, Math.round(window.innerHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  camera.aspect = w / h;
  camera.update();
  renderer?.resize(w, h);
}

function syncLocalLightsWithWeather(): void {
  const meta = FRONTIER_WEATHERS[selectedWeather];
  let extScale = 0;
  let intScale = 0;
  if (localLightMode === "off") {
    extScale = 0;
    intScale = 0;
  } else if (localLightMode === "on") {
    extScale = Math.max(0.95, meta.exteriorLightScale) * localLightMultiplier;
    intScale = Math.max(1.15, meta.interiorLightScale) * localLightMultiplier;
  } else {
    extScale = meta.exteriorLightScale * localLightMultiplier;
    intScale = meta.interiorLightScale * localLightMultiplier;
  }
  for (const item of mountedLights) {
    const scale = item.role === "interior" ? intScale : extScale;
    item.light.intensity = item.baseIntensity * scale;
    item.light.casts_shadow = localLightShadowsEnabled && item.baseShadow && scale > 0.05;
  }
}

function syncGroundCoverVisibility(): void {
  for (const [key, entries] of Object.entries(gcGroups) as [
    GroundCoverGroupKey,
    { layer: GroundCoverLayer; baseCellSize: number; baseMaxDistance: number; baseFadeStart: number }[]
  ][]) {
    const on = gcMasterEnabled && gcGroupEnabled[key];
    for (const entry of entries) {
      entry.layer.enabled = on;
    }
  }
}

function setNavMode(mode: NavMode): void {
  navMode = mode;
  orbit.enabled = mode === "orbit";
  walk.enabled = mode === "walk";
  if (mode === "walk") {
    walk.setOrientation();
    walk.stop();
  } else {
    const fwd = camera.forward;
    orbit.target.set(
      camera.position.x + fwd.x * 16,
      camera.position.y + fwd.y * 16,
      camera.position.z + fwd.z * 16
    );
    orbit.reset();
  }
  const hint = document.querySelector<HTMLElement>("#hint");
  if (hint) {
    hint.textContent =
      mode === "walk"
        ? "WASD 穿行 · Q/E 升降 · Shift 冲刺 · 鼠标左键拖拽环视 · 1–5 切机位 · Space 暂停风场 · H 隐藏 HUD"
        : "鼠标拖拽环绕 · 滚轮缩放 · 右键平移 · 1–5 切机位 · Space 暂停风场 · H 隐藏 HUD";
  }
  panel.invalidate();
}

function applyQualityTier(tier: FrontierQualityTier): void {
  activeQualityTier = tier;
  if (!renderer) return;
  const isUltra = tier === "ultra";
  const meta = FRONTIER_WEATHERS[selectedWeather];
  const scale = isUltra ? 1.0 : 0.90;
  renderer.fsr3_enabled = true;
  renderer.temporal_jitter_enabled = true;
  renderer.setResolutionScale(scale);
  renderer.packed_visibility_sse_threshold = isUltra ? 1.5 : 2.1;
  renderer.packed_visibility_motion_sse_scale = 1.15;
  renderer.setVsmSettings({
    filterMode: isUltra ? "soft-pcss" : "stable-pcf",
    localShadowFilterMode: isUltra ? "soft-pcss" : "stable-pcf",
    shadowLodErrorTexels: isUltra ? 2.0 : 3.0,
    dirtyPageBudget: isUltra ? 112 : 96,
    wpoDisableDistance: 48,
    separateStaticDynamicCache: true,
    alphaTestedShadowMaxDistance: isUltra ? 150 : 130
  });
  const sssrOn = isUltra ? true : meta.sssrEnabled;
  renderer.setScreenSpaceReflectionsSettings({
    enabled: sssrOn,
    reflectionResolution: isUltra ? "full-rate" : "low-rate",
    strength: meta.sssrStrength,
    maxRoughness: meta.sssrMaxRoughness,
    roughnessFadeEnd: meta.sssrRoughnessFadeEnd
  });
  renderer.setGlobalIlluminationSettings({
    enabled: query.get("gi") !== "0",
    profile: isUltra ? "quality" : "performance",
    contactOcclusion: 0.5
  });
  renderer.invalidateTemporalHistory();
  panel.invalidate();
}

function resolveWeatherId(raw: string | null): FrontierWeatherId {
  if (!raw) return "fairCumulus";
  if (raw in FRONTIER_WEATHERS) return raw as FrontierWeatherId;
  const alias: Record<string, FrontierWeatherId> = {
    mist: "morningMist",
    dawn: "morningMist",
    sun: "fairCumulus",
    day: "fairCumulus",
    dusk: "goldenDusk",
    rain: "lightRain",
    night: "moonlitNight",
    snow: "blizzard",
    heavysnow: "blizzard",
    snowfall: "blizzard"
  };
  return alias[raw.toLowerCase()] ?? "morningMist";
}

function setWeather(id: FrontierWeatherId): void {
  selectedWeather = id;
  const meta = FRONTIER_WEATHERS[id];
  const fogOverride = query.get("fog");
  const cloudsOverride = query.get("clouds");
  const fogEnabled = fogOverride === "1" ? true : fogOverride === "0" ? false : meta.fogEnabled;
  const cloudsEnabled = cloudsOverride === "1" ? true : cloudsOverride === "0" ? false : meta.cloudsEnabled;

  // Pacific Northwest Cascade latitude (~47°N)
  scene.weather.setAstronomy({
    latitudeDeg: 47,
    dayOfYear: 268,
    northAzimuthDeg: 28
  });
  const controlsPatch = {
    cloudsEnabled,
    cloudQuality: "balanced" as const,
    cloudCoverage: meta.cloudCoverage,
    cirrusCoverage: meta.cirrusCoverage,
    hazeTurbidity: meta.hazeTurbidity,
    fogEnabled,
    froxelEnabled: fogEnabled && meta.froxelEnabled,
    fogQuality: "balanced" as const,
    fogDensity: meta.fogDensity,
    lightShaftsEnabled: fogEnabled && meta.lightShaftsEnabled,
    precipitationEnabled: meta.precipitationEnabled,
    precipitationQuality: "balanced" as const,
    precipitationType: meta.precipitationType,
    ...(meta.precipitationIntensity !== undefined ? { precipitationIntensity: meta.precipitationIntensity } : {}),
    ...(meta.dropletSize !== undefined ? { dropletSize: meta.dropletSize } : {}),
    ...(meta.streakLength !== undefined ? { streakLength: meta.streakLength } : {}),
    surfaceWeatherEnabled: true,
    lightningEnabled: meta.lightningEnabled,
    ...(meta.lightningFrequency !== undefined ? { lightningFrequency: meta.lightningFrequency } : {}),
    exposureHoldEnabled: true,
    windSpeed: meta.windSpeed,
    windDirectionDeg: meta.windDirectionDeg
  };
  const surfacePatch = {
    wetness: meta.wetness,
    puddleLevel: meta.puddleLevel,
    snowAccumulation: meta.snowAccumulation
  };

  if (weatherPanelCtrl) {
    weatherPanelCtrl.applyPreset(id as WeatherPresetId, {
      syncTimeOfDay: false,
      timeOfDay: meta.timeOfDay,
      sunOverride: {
        sunAzimuthDeg: meta.sunOverride.sunAzimuthDeg,
        sunElevationDeg: meta.sunOverride.sunElevationDeg
      },
      northAzimuthDeg: 28,
      controls: controlsPatch,
      surface: surfacePatch,
      overrides: meta.overrides
    });
    scene.weather.configure({ syncFoliageWind: true, timeSpeed: 0 });
  } else {
    scene.weather.clearSliderOverrides();
    scene.weather.configure({
      ...controlsPatch,
      syncFoliageWind: true,
      timeSpeed: 0
    });
    scene.weather.resetLightning();
    scene.weather.setPreset(id as WeatherPresetId, { syncTimeOfDay: false, syncSurface: true });
    scene.weather.setTimeOfDay(meta.timeOfDay);
    scene.weather.setInertiaState(surfacePatch);
    scene.weather.setOverrides(meta.overrides);
  }
  if (meta.sunOverride.moonAzimuthDeg !== undefined || meta.sunOverride.moonElevationDeg !== undefined) {
    scene.weather.setAstronomy({
      override: {
        sunAzimuthDeg: meta.sunOverride.sunAzimuthDeg,
        sunElevationDeg: meta.sunOverride.sunElevationDeg,
        moonAzimuthDeg: meta.sunOverride.moonAzimuthDeg,
        moonElevationDeg: meta.sunOverride.moonElevationDeg
      }
    });
  }

  scene.physical_environment.setSkyIblScale(meta.skyIblScale);

  // Per-mood smart SSSR (active on dewy/wet/rain/night moods; zero wasted cost on dry matte sunlight/snow)
  if (renderer) {
    const sssrQuery = query.get("sssr");
    const sssrOn =
      sssrQuery === "1"
        ? true
        : sssrQuery === "0"
          ? false
          : activeQualityTier === "ultra"
            ? true
            : meta.sssrEnabled;
    renderer.setScreenSpaceReflectionsSettings({
      enabled: sssrOn,
      reflectionResolution: activeQualityTier === "ultra" ? "full-rate" : "low-rate",
      strength: meta.sssrStrength,
      maxRoughness: meta.sssrMaxRoughness,
      roughnessFadeEnd: meta.sssrRoughnessFadeEnd
    });
    const [keyValue, speedUp, speedDown] = meta.exposureKey;
    renderer.setExposureSettings({ keyValue, speedUp, speedDown });
  }

  // Per-mood GT7 Filmic color grading + physical scatter bloom + UE5 local exposure + RCAS sharpness
  scene.postProcess.set(meta.postProcess);
  if (query.get("bloom") === "0") {
    scene.postProcess.set({ bloom: { enabled: false } });
  }
  if (query.get("localExposure") === "0") {
    scene.postProcess.set({ localExposure: { enabled: false } });
  }
  if (renderer) {
    renderer.bloom_enabled = scene.postProcess.bloom.enabled;
    renderer.lens_flare_enabled = scene.postProcess.lensFlare.enabled;
  }

  syncLocalLightsWithWeather();
  renderer?.resetExposure();
  renderer?.invalidateTemporalHistory();
  panel.invalidate();
}

function setCameraPose(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  fov?: number
): void {
  if (fov !== undefined) camera.fovDegrees = fov;
  camera.position.set(eye[0], eye[1], eye[2]);
  orbit.target.set(target[0], target[1], target[2]);
  camera.lookAt(orbit.target);
  camera.update();
  orbit.reset();
  walk.lookAt(orbit.target);
  walk.saveState();
  walk.stop();
  renderer?.invalidateTemporalHistory();
  panel.invalidate();
}

function setViewpoint(id: ViewpointId): void {
  const spec = viewpoints.find((v) => v.id === id) ?? viewpoints[0];
  if (!spec) return;
  selectedViewpoint = spec.id;
  setCameraPose(spec.eye, spec.target, spec.fov);
  renderer?.invalidateTemporalHistory();
}

/**
 * Wires the engine-native 4-layer AAA Terrain AppearanceGraph:
 * Macro albedo + height-modulated Meadow/Forest/Trail splat + world-space macro anti-tiling
 * + optional Layer 4 World-Space Bi-Planar Steep-Slope Basalt Cliff Rock.
 */
function applyTerrainDetailSplatGraph(
  terrainMat: StandardMaterial,
  detailMeadow: StandardMaterial,
  detailForest: StandardMaterial,
  detailTrail: StandardMaterial,
  means?: FrontierOfflineMeta["terrainDetailMeans"],
  detailCliff?: StandardMaterial
): boolean {
  const macroAlbTex = terrainMat.texture_albedo;
  const splatTex = terrainMat.texture_orm;
  const mAlb = detailMeadow.texture_albedo;
  const mNorm = detailMeadow.texture_normal;
  const fAlb = detailForest.texture_albedo;
  const fNorm = detailForest.texture_normal;
  const tAlb = detailTrail.texture_albedo;
  const tNorm = detailTrail.texture_normal;
  if (!macroAlbTex || !splatTex || !mAlb || !mNorm || !fAlb || !fNorm || !tAlb || !tNorm) {
    return false;
  }

  const cAlb = detailCliff?.texture_albedo;
  const cNorm = detailCliff?.texture_normal;
  const worldScale = (frontierMeta?.stats.worldSizeMeters ?? 1024) / 220;
  applyTerrainAppearanceMaterial(terrainMat, {
    macroAlbedo: macroAlbTex,
    splat: splatTex,
    meadow: { albedo: mAlb, normal: mNorm, tileRepeat: Math.round(58 * worldScale), meanLinearRgb: means?.meadow, normalStrength: 1.05, roughness: 0.86 },
    forest: { albedo: fAlb, normal: fNorm, tileRepeat: Math.round(52 * worldScale), meanLinearRgb: means?.forest, normalStrength: 1.18, roughness: 0.84 },
    trail: { albedo: tAlb, normal: tNorm, tileRepeat: Math.round(64 * worldScale), meanLinearRgb: means?.trail, normalStrength: 1.35, roughness: 0.90 },
    cliff: cAlb && cNorm
      ? {
          albedo: cAlb,
          normal: cNorm,
          metersPerTile: 7.5,
          normalStrength: 1.40,
          roughness: 0.80,
          slopeStart: 0.84,
          slopeEnd: 0.56,
          albedoTint: [0.70, 0.71, 0.70]
        }
      : undefined
  });
  return true;
}

/**
 * Wires a firefly-free native AppearanceGraph onto Mirror Lake:
 * - `uv0` samples the 1024² baked Beer-Lambert bathymetry + shoreline micro-foam map
 * - World-space dual-scale rotated ripples eliminate repeating tile grids across the 270m lake
 * - Roughness 0.082 crosses SSSR's temporal firefly-clamp threshold (r >= 0.07) cleanly!
 */
function applyMirrorLakeWaterAppearance(waterMat: StandardMaterial): boolean {
  const depthAlb = waterMat.texture_albedo;
  const rippleNrm = waterMat.texture_normal;
  if (!depthAlb || !rippleNrm) return false;

  const g = new AppearanceGraphBuilder();
  const uv0 = g.input("uv0", 2, "geometry");
  const wpos = g.input("worldPosition", 3, "geometry");
  const px = g.swizzle(wpos, [0]);
  const pz = g.swizzle(wpos, [2]);

  const depthSample = g.texture(snapshotAppearanceTexture(depthAlb, "srgb-rgb", [0, 0], [1, 1]), uv0);
  const baseColor = g.swizzle(depthSample, [0, 1, 2]);

  const nrmBinding = snapshotAppearanceTexture(rippleNrm, "linear-rgb", [0, 0], [1, 1], 0, undefined, [0.5, 0.5, 1, 1]);
  const uvFine = g.combine(g.operation("multiply", px, g.constant(0.055)), g.operation("multiply", pz, g.constant(0.055)));
  const uvBroad = g.combine(
    g.operation("subtract", g.operation("multiply", px, g.constant(0.022)), g.operation("multiply", pz, g.constant(0.017))),
    g.operation("add", g.operation("multiply", px, g.constant(0.017)), g.operation("multiply", pz, g.constant(0.022)))
  );
  const nFine = g.swizzle(g.texture(nrmBinding, uvFine), [0, 1]);
  const nBroad = g.swizzle(g.texture(nrmBinding, uvBroad), [0, 1]);
  const dFine = g.operation("subtract", g.operation("multiply", nFine, g.constant([1.3, 1.3])), g.constant([0.65, 0.65]));
  const dBroad = g.operation("subtract", g.operation("multiply", nBroad, g.constant([1.1, 1.1])), g.constant([0.55, 0.55]));
  const nXY = g.operation("add", dFine, dBroad);

  g.output("baseColor", baseColor);
  g.output("alpha", g.constant(1));
  g.output("normalTS", g.combine(nXY, g.constant(1)));
  g.output("roughness", g.constant(0.082));
  g.output("occlusion", g.constant(1));
  g.output("metallic", g.constant(0.02));
  g.output("emissive", g.constant([0, 0, 0]));
  g.output("translucencyColor", g.constant([0, 0, 0]));
  g.output("translucencyWeight", g.constant(0));
  g.output("subsurfacePower", g.constant(12));
  g.output("subsurfaceThickness", g.constant(0.35));
  g.output("ior", g.constant(1.333));
  g.output("specularWeight", g.constant(1));
  g.output("specularColor", g.constant([1, 1, 1]));
  g.output("coatWeight", g.constant(0));
  g.output("coatRoughness", g.constant(1));
  g.output("coatNormalTS", g.constant([0, 0, 1]));

  waterMat.texture_normal = undefined;
  waterMat.appearance_definition = new AppearanceMaterialDefinition(g.build());
  return true;
}

/**
 * Upgrades the outer Cascade Vista Mountain Ring with world-space multi-scale basalt rock detail
 * so distant snow-capped peaks stay razor-sharp even up close instead of blurring at 4m/texel!
 */
function applyVistaMountainsAppearance(vistaMat: StandardMaterial, detailCliff: StandardMaterial): boolean {
  const macroAlb = vistaMat.texture_albedo;
  const macroNrm = vistaMat.texture_normal;
  const rockAlb = detailCliff.texture_albedo;
  const rockNrm = detailCliff.texture_normal;
  if (!macroAlb || !macroNrm || !rockAlb || !rockNrm) return false;

  const g = new AppearanceGraphBuilder();
  const uv0 = g.input("uv0", 2, "geometry");
  const wpos = g.input("worldPosition", 3, "geometry");
  const px = g.swizzle(wpos, [0]);
  const py = g.swizzle(wpos, [1]);
  const pz = g.swizzle(wpos, [2]);

  const mAlb = g.swizzle(g.texture(snapshotAppearanceTexture(macroAlb, "srgb-rgb", [0, 0], [1, 1]), uv0), [0, 1, 2]);
  const mNrm = g.swizzle(
    g.texture(snapshotAppearanceTexture(macroNrm, "linear-rgb", [0, 0], [1, 1], 0, undefined, [0.5, 0.5, 1, 1]), uv0),
    [0, 1]
  );

  const rockAlbB = snapshotAppearanceTexture(rockAlb, "srgb-rgb", [0, 0], [1, 1]);
  const rockNrmB = snapshotAppearanceTexture(rockNrm, "linear-rgb", [0, 0], [1, 1], 0, undefined, [0.5, 0.5, 1, 1]);
  // World-space oblique crag strata UV (22m tile) + broad mountain banding (85m tile)
  const uvDet = g.combine(
    g.operation("add", g.operation("multiply", px, g.constant(0.036)), g.operation("multiply", pz, g.constant(0.024))),
    g.operation("add", g.operation("multiply", py, g.constant(0.048)), g.operation("multiply", pz, g.constant(-0.018)))
  );
  const uvBroad = g.combine(
    g.operation("subtract", g.operation("multiply", px, g.constant(0.010)), g.operation("multiply", pz, g.constant(0.008))),
    g.operation("multiply", py, g.constant(0.014))
  );
  const rDet = g.swizzle(g.texture(rockAlbB, uvDet), [0, 1, 2]);
  const rBroad = g.swizzle(g.texture(rockAlbB, uvBroad), [0, 1, 2]);
  const rLuma = g.operation(
    "add",
    g.operation("multiply", g.swizzle(rDet, [1]), g.constant(0.65)),
    g.operation("multiply", g.swizzle(rBroad, [1]), g.constant(0.35))
  );
  // Protect crisp white alpine glacier snow from darkening excessively while injecting crisp rock crags!
  const snowHint = g.operation(
    "clamp",
    g.operation("multiply", g.operation("subtract", g.swizzle(mAlb, [2]), g.constant(0.32)), g.constant(2.5)),
    g.constant(0),
    g.constant(1)
  );
  const rockMod = g.operation(
    "mix",
    g.operation("clamp", g.operation("add", g.constant(0.56), g.operation("multiply", rLuma, g.constant(2.35))), g.constant(0.48), g.constant(1.42)),
    g.operation("clamp", g.operation("add", g.constant(0.84), g.operation("multiply", rLuma, g.constant(0.55))), g.constant(0.82), g.constant(1.12)),
    snowHint
  );
  const finalColor = g.operation("multiply", mAlb, g.combine(rockMod, rockMod, rockMod));

  const mNrmXY = g.operation("subtract", g.operation("multiply", mNrm, g.constant([2.0, 2.0])), g.constant([1.0, 1.0]));
  const rNrm = g.swizzle(g.texture(rockNrmB, uvDet), [0, 1]);
  const rNrmXY = g.operation("subtract", g.operation("multiply", rNrm, g.constant([2.1, 2.1])), g.constant([1.05, 1.05]));
  const nrmStrength = g.operation("mix", g.constant(0.75), g.constant(0.24), snowHint);
  const finalNrmXY = g.operation("add", mNrmXY, g.operation("multiply", rNrmXY, g.combine(nrmStrength, nrmStrength)));

  g.output("baseColor", finalColor);
  g.output("alpha", g.constant(1));
  g.output("normalTS", g.combine(finalNrmXY, g.constant(1)));
  g.output("roughness", g.operation("mix", g.constant(0.88), g.constant(0.68), snowHint));
  g.output("occlusion", g.constant(1));
  g.output("metallic", g.constant(0));
  g.output("emissive", g.constant([0, 0, 0]));
  g.output("translucencyColor", g.constant([0, 0, 0]));
  g.output("translucencyWeight", g.constant(0));
  g.output("subsurfacePower", g.constant(12));
  g.output("subsurfaceThickness", g.constant(0.35));
  g.output("ior", g.constant(1.5));
  g.output("specularWeight", g.constant(1));
  g.output("specularColor", g.constant([1, 1, 1]));
  g.output("coatWeight", g.constant(0));
  g.output("coatRoughness", g.constant(1));
  g.output("coatNormalTS", g.constant([0, 0, 1]));

  vistaMat.texture_normal = undefined;
  vistaMat.draw_side = DrawSide.Double;
  vistaMat.appearance_definition = new AppearanceMaterialDefinition(g.build());
  return true;
}

function rebuildLiveGroundCoverSurface(resolution = 512): number {
  if (!liveBiomeSource) return 0;
  const t0 = performance.now();
  const s = liveBiomeSource;
  const densityRgba = computeFrontierGroundCoverDensityRgba({
    width: resolution,
    height: resolution,
    originX: s.originX,
    originZ: s.originZ,
    sizeX: s.sizeX,
    sizeZ: s.sizeZ,
    gridRes: s.gridRes,
    regions: s.regions,
    roadMask: s.roadMask,
    creekMask: s.creekMask,
    padMask: s.padMask,
    grassSeed: liveGrassSeed,
    meadowDensity: liveMeadowDensity,
    fernDensity: liveFernDensity,
    mossDensity: liveMossDensity,
    litterDensity: 1.0
  });

  scene.groundCoverSurface = GroundCoverSurface.fromHeightfield({
    originX: s.originX,
    originZ: s.originZ,
    sizeX: s.sizeX,
    sizeZ: s.sizeZ,
    width: s.gridRes,
    height: s.gridRes,
    worldHeights: s.worldHeights,
    densityMap: { width: resolution, height: resolution, data: densityRgba },
    albedoMap: { width: s.albedoWidth, height: s.albedoHeight, data: s.terrainAlbedo },
    flatGroundColor: [0.08, 0.11, 0.05]
  });
  lastRescatterMs = performance.now() - t0;
  panel.invalidate();
  return lastRescatterMs;
}

async function mountPrebakedGroundCover(gcMeta: BakedGroundCoverMeta, gcBuf: ArrayBuffer): Promise<void> {
  const t = gcMeta.terrain;
  const [geomBuf, rootAlbImg, decodedTexSets] = await Promise.all([
    gunzipSlice(gcBuf, gcMeta.geomGzipOffset, gcMeta.geomGzipBytes),
    decodeOpaqueWebpRgba(gcBuf, t.albedoWebpOffset, t.albedoWebpBytes),
    Promise.all(
      gcMeta.textureSets.map(async (ts) => {
        const [albImg, alphaImg, normImg] = await Promise.all([
          decodeOpaqueWebpRgba(gcBuf, ts.albedoOffset, ts.albedoBytes),
          ts.alphaOffset !== null && ts.alphaBytes > 0
            ? decodeOpaqueWebpRgba(gcBuf, ts.alphaOffset, ts.alphaBytes)
            : Promise.resolve(null),
          ts.normalOffset !== null && ts.normalBytes > 0
            ? decodeOpaqueWebpRgba(gcBuf, ts.normalOffset, ts.normalBytes)
            : Promise.resolve(null)
        ]);
        const albRgba = albImg.data;
        if (alphaImg) {
          const aData = alphaImg.data;
          const px = ts.width * ts.height;
          for (let p = 0; p < px; p++) {
            albRgba[p * 4 + 3] = aData[p * 4]!;
          }
        }
        const albMips = buildCoverageMipChainFast(albRgba, ts.width, ts.height, ts.alphaCutoff, 2.4);
        const normMips = normImg ? buildNormalMipChainFast(normImg.data, ts.width, ts.height) : undefined;
        return { width: ts.width, height: ts.height, albMips, normMips };
      })
    )
  ]);

  const worldHeights = new Float32Array(geomBuf, t.heightOffset, t.heightBytes / 4);
  const densityData = new Uint8Array(geomBuf, t.densityOffset, t.densityBytes);
  const albedoData = rootAlbImg.data;

  liveBiomeSource = {
    originX: t.originX,
    originZ: t.originZ,
    sizeX: t.sizeX,
    sizeZ: t.sizeZ,
    gridRes: t.gridRes,
    worldHeights,
    terrainAlbedo: albedoData,
    albedoWidth: t.albedoWidth,
    albedoHeight: t.albedoHeight,
    regions: new Uint8Array(geomBuf, t.liveRegionsOffset, t.liveRegionsBytes),
    roadMask: new Uint8Array(geomBuf, t.liveRoadOffset, t.liveRoadBytes),
    creekMask: new Uint8Array(geomBuf, t.liveCreekOffset, t.liveCreekBytes),
    padMask: new Uint8Array(geomBuf, t.livePadOffset, t.livePadBytes)
  };

  scene.groundCoverSurface = GroundCoverSurface.fromHeightfield({
    originX: t.originX,
    originZ: t.originZ,
    sizeX: t.sizeX,
    sizeZ: t.sizeZ,
    width: t.gridRes,
    height: t.gridRes,
    worldHeights,
    densityMap: { width: t.densityWidth, height: t.densityHeight, data: densityData },
    albedoMap: { width: t.albedoWidth, height: t.albedoHeight, data: albedoData },
    flatGroundColor: [0.08, 0.11, 0.05]
  });

  const registerLayer = (group: GroundCoverGroupKey, layer: GroundCoverLayer) => {
    scene.addGroundCoverLayer(layer);
    gcGroups[group].push({
      layer,
      baseCellSize: layer.cellSize,
      baseMaxDistance: layer.maxDistance,
      baseFadeStart: layer.fadeStartDistance
    });
  };

  // Channel R (0): Lush wild Pacific Northwest knee-high curved meadow grass blades (extended to 48m!)
  registerLayer(
    "meadow",
    new GroundCoverLayer({
      name: "pnw_meadow_tall_grass",
      densityChannel: 0,
      cellSize: 0.12,
      bladesPerCell: 4,
      maxDistance: 48,
      fadeStartDistance: 32,
      lodDistance: 18,
      bladeWidth: 0.024,
      bladeHeight: 0.46,
      heightRandomness: 0.48,
      leanMin: 0.16,
      leanMax: 0.50,
      curveFactor: 0.68,
      clumpScale: 2.2,
      clumpStrength: 0.65,
      distanceWidening: 1.95,
      minSlopeCos: 0.36,
      minDensity: 0.05,
      seed: 109,
      baseColor: [0.015, 0.030, 0.008],
      tipColor: [0.078, 0.118, 0.026],
      clumpColor: [0.165, 0.142, 0.048],
      subsurfaceColor: [0.30, 0.52, 0.09],
      subsurfaceWeight: 0.40,
      subsurfacePower: 7.5,
      subsurfaceThickness: 0.30,
      roughness: 0.48,
      windStrength: 0.10,
      windFlutter: 0.20,
      rootAo: 0.22,
      rootColorBlend: 0.36,
      rootNormalBlend: 0.52
    })
  );

  // Mid-to-Far Woodland Bracken & Sedge Understory Carpet (0 -> 92m seamless hillside coverage: kills 42m bald slope cutoff!)
  registerLayer(
    "meadow",
    new GroundCoverLayer({
      name: "pnw_hillside_bracken_far",
      densityChannel: 1,
      cellSize: 0.62,
      bladesPerCell: 2,
      maxDistance: 92,
      fadeStartDistance: 64,
      lodDistance: 24,
      bladeWidth: 0.088,
      bladeHeight: 0.68,
      heightRandomness: 0.52,
      leanMin: 0.24,
      leanMax: 0.62,
      curveFactor: 0.78,
      clumpScale: 3.4,
      clumpStrength: 0.72,
      distanceWidening: 2.15,
      minSlopeCos: 0.24,
      minDensity: 0.04,
      seed: 263,
      baseColor: [0.014, 0.028, 0.009],
      tipColor: [0.058, 0.094, 0.024],
      clumpColor: [0.105, 0.108, 0.036],
      subsurfaceColor: [0.24, 0.44, 0.09],
      subsurfaceWeight: 0.30,
      subsurfacePower: 7.5,
      subsurfaceThickness: 0.36,
      roughness: 0.60,
      windStrength: 0.08,
      windFlutter: 0.14,
      rootAo: 0.26,
      rootColorBlend: 0.48,
      rootNormalBlend: 0.58
    })
  );

  // Shorter feathery grass hugging the gravel road & concrete retaining wall verges
  registerLayer(
    "meadow",
    new GroundCoverLayer({
      name: "pnw_verge_grass",
      densityChannel: 0,
      cellSize: 0.16,
      bladesPerCell: 2,
      maxDistance: 30,
      fadeStartDistance: 20,
      lodDistance: 12,
      bladeWidth: 0.022,
      bladeHeight: 0.23,
      heightRandomness: 0.44,
      leanMin: 0.12,
      leanMax: 0.42,
      curveFactor: 0.58,
      clumpScale: 1.6,
      clumpStrength: 0.52,
      distanceWidening: 1.70,
      minSlopeCos: 0.30,
      minDensity: 0.03,
      seed: 211,
      baseColor: [0.022, 0.042, 0.010],
      tipColor: [0.102, 0.142, 0.032],
      clumpColor: [0.195, 0.160, 0.058],
      subsurfaceColor: [0.34, 0.56, 0.09],
      subsurfaceWeight: 0.38,
      subsurfacePower: 8.0,
      subsurfaceThickness: 0.32,
      roughness: 0.52,
      windStrength: 0.08,
      windFlutter: 0.16,
      rootAo: 0.26,
      rootColorBlend: 0.42,
      rootNormalBlend: 0.56
    })
  );

  // Channels R / G / B / A: 8 Real Poly Haven Photogrammetry 3D PBR Understory Meshes!
  const meshByKey = new Map(gcMeta.meshes.map((m) => [m.key, m]));
  const addMeshSpec = (
    key: string,
    group: GroundCoverGroupKey,
    spec: {
      readonly densityChannel: 0 | 1 | 2 | 3;
      readonly cellSize: number;
      readonly maxDistance: number;
      readonly fadeStartDistance: number;
      readonly scale: number;
      readonly heightRandomness: number;
      readonly slopeAlign: number;
      readonly minDensity: number;
      readonly seed: number;
      readonly roughness: number;
      readonly sssWeight: number;
      readonly sssColor: readonly [number, number, number];
      readonly windStrength: number;
      readonly windFlutter: number;
      readonly rootAo: number;
      readonly rootColorBlend: number;
      readonly rootNormalBlend: number;
      readonly baseTint?: readonly [number, number, number];
    }
  ) => {
    const gm = meshByKey.get(key);
    if (!gm) return;
    const ts = decodedTexSets[gm.textureSetIndex]!;
    const positions = new Float32Array(geomBuf, gm.posOffset, gm.posBytes / 4);
    const normals = new Float32Array(geomBuf, gm.normOffset, gm.normBytes / 4);
    const uvs = new Float32Array(geomBuf, gm.uvOffset, gm.uvBytes / 4);
    const indices = new Uint32Array(geomBuf, gm.idxOffset, gm.idxBytes / 4);

    const proto: GroundCoverMeshPrototype = {
      name: gm.name,
      positions,
      normals,
      uvs,
      indices,
      albedoMap: { width: ts.width, height: ts.height, data: ts.albMips[0]!.data, mips: ts.albMips },
      normalMap: ts.normMips
        ? { width: ts.width, height: ts.height, data: ts.normMips[0]!.data, mips: ts.normMips }
        : undefined,
      alphaCutoff: gm.alphaCutoff,
      baseScale: spec.scale,
      slopeAlign: spec.slopeAlign
    };

    registerLayer(
      group,
      new GroundCoverLayer({
        name: gm.key,
        mesh: proto,
        densityChannel: spec.densityChannel,
        cellSize: spec.cellSize,
        bladesPerCell: 1,
        maxDistance: spec.maxDistance,
        fadeStartDistance: spec.fadeStartDistance,
        heightRandomness: spec.heightRandomness,
        minSlopeCos: group === "moss" || group === "fern" ? 0.22 : 0.38,
        minDensity: spec.minDensity,
        seed: spec.seed,
        baseColor: spec.baseTint ?? [1.0, 1.0, 1.0],
        subsurfaceColor: spec.sssColor,
        subsurfaceWeight: spec.sssWeight,
        subsurfacePower: 7.5,
        subsurfaceThickness: 0.34,
        roughness: spec.roughness,
        windStrength: spec.windStrength,
        windFlutter: spec.windFlutter,
        rootAo: spec.rootAo,
        rootColorBlend: spec.rootColorBlend,
        rootNormalBlend: spec.rootNormalBlend,
        slopeAlign: spec.slopeAlign
      })
    );
  };

  // Channel G (1): Official NVIDIA SpeedTree Boston Fern + Poly Haven Sword Ferns extending cleanly up hillsides!
  addMeshSpec("st_boston_fern", "fern", {
    densityChannel: 1, cellSize: 1.05, maxDistance: 44, fadeStartDistance: 30,
    scale: 1.25, heightRandomness: 0.42, slopeAlign: 0.38, minDensity: 0.10, seed: 397,
    roughness: 0.54, sssWeight: 0.42, sssColor: [0.30, 0.54, 0.10],
    windStrength: 0.10, windFlutter: 0.12, rootAo: 0.28, rootColorBlend: 0.28, rootNormalBlend: 0.26,
    baseTint: [0.66, 0.78, 0.56]
  });
  addMeshSpec("fern_b", "fern", {
    densityChannel: 1, cellSize: 0.88, maxDistance: 52, fadeStartDistance: 36,
    scale: 1.50, heightRandomness: 0.42, slopeAlign: 0.35, minDensity: 0.07, seed: 307,
    roughness: 0.48, sssWeight: 0.52, sssColor: [0.34, 0.62, 0.11],
    windStrength: 0.14, windFlutter: 0.20, rootAo: 0.26, rootColorBlend: 0.22, rootNormalBlend: 0.24,
    baseTint: [0.80, 0.92, 0.70]
  });
  addMeshSpec("fern_c", "fern", {
    densityChannel: 1, cellSize: 1.18, maxDistance: 68, fadeStartDistance: 46,
    scale: 1.72, heightRandomness: 0.46, slopeAlign: 0.35, minDensity: 0.08, seed: 353,
    roughness: 0.50, sssWeight: 0.48, sssColor: [0.34, 0.60, 0.11],
    windStrength: 0.14, windFlutter: 0.18, rootAo: 0.26, rootColorBlend: 0.24, rootNormalBlend: 0.26,
    baseTint: [0.76, 0.88, 0.66]
  });

  // Channel R (0): Official NVIDIA SpeedTree Backyard Grass + Poly Haven 3D Grass Clumps mixing into the blade sea
  addMeshSpec("st_backyard_grass", "meadow", {
    densityChannel: 0, cellSize: 0.74, maxDistance: 34, fadeStartDistance: 24,
    scale: 1.35, heightRandomness: 0.45, slopeAlign: 0.40, minDensity: 0.12, seed: 491,
    roughness: 0.48, sssWeight: 0.48, sssColor: [0.38, 0.64, 0.10],
    windStrength: 0.16, windFlutter: 0.24, rootAo: 0.26, rootColorBlend: 0.26, rootNormalBlend: 0.28,
    baseTint: [0.92, 0.98, 0.82]
  });
  addMeshSpec("grass_tuft_mid", "meadow", {
    densityChannel: 0, cellSize: 0.64, maxDistance: 32, fadeStartDistance: 22,
    scale: 1.85, heightRandomness: 0.44, slopeAlign: 0.42, minDensity: 0.12, seed: 443,
    roughness: 0.48, sssWeight: 0.50, sssColor: [0.36, 0.62, 0.10],
    windStrength: 0.14, windFlutter: 0.22, rootAo: 0.28, rootColorBlend: 0.26, rootNormalBlend: 0.30,
    baseTint: [0.86, 0.95, 0.70]
  });

  // Channel B (2): Damp creek-bank & forest floor mossy carpets (`moss_01`)
  addMeshSpec("moss_patch", "moss", {
    densityChannel: 2, cellSize: 0.48, maxDistance: 30, fadeStartDistance: 22,
    scale: 1.35, heightRandomness: 0.36, slopeAlign: 0.90, minDensity: 0.10, seed: 547,
    roughness: 0.86, sssWeight: 0.26, sssColor: [0.24, 0.46, 0.09],
    windStrength: 0.0, windFlutter: 0.0, rootAo: 0.38, rootColorBlend: 0.26, rootNormalBlend: 0.50,
    baseTint: [0.68, 0.82, 0.48]
  });

  // Channel A (3): Fallen dry conifer branches & shed pine bark (`dry_branches_medium_01`, `bark_debris_01`)
  addMeshSpec("dry_branch", "litter", {
    densityChannel: 3, cellSize: 1.55, maxDistance: 34, fadeStartDistance: 24,
    scale: 0.85, heightRandomness: 0.42, slopeAlign: 0.88, minDensity: 0.14, seed: 613,
    roughness: 0.90, sssWeight: 0.0, sssColor: [0.20, 0.15, 0.10],
    windStrength: 0.0, windFlutter: 0.0, rootAo: 0.46, rootColorBlend: 0.16, rootNormalBlend: 0.35
  });
  addMeshSpec("bark_debris", "litter", {
    densityChannel: 3, cellSize: 0.95, maxDistance: 28, fadeStartDistance: 20,
    scale: 1.05, heightRandomness: 0.38, slopeAlign: 0.92, minDensity: 0.12, seed: 677,
    roughness: 0.90, sssWeight: 0.0, sssColor: [0.22, 0.16, 0.10],
    windStrength: 0.0, windFlutter: 0.0, rootAo: 0.44, rootColorBlend: 0.20, rootNormalBlend: 0.42
  });
}

// Film-grade practical light color-temperature & intensity grading:
// Warm 2400K-3000K amber/sodium shelter lights contrasting against a cool 5600K watchtower security searchlight
const CINEMATIC_LIGHT_TUNING: Readonly<
  Record<
    string,
    {
      readonly color: readonly [number, number, number];
      readonly intensity: number;
      readonly role: "exterior" | "interior";
    }
  >
> = {
  tripod_flood_1: { color: [1.0, 0.72, 0.40], intensity: 40, role: "exterior" },
  tripod_flood_2: { color: [1.0, 0.62, 0.28], intensity: 34, role: "exterior" },
  tower_searchlight_apron: { color: [0.76, 0.89, 1.0], intensity: 56, role: "exterior" },
  garage_security_light: { color: [1.0, 0.62, 0.28], intensity: 11, role: "exterior" },
  entry_wall_lamp: { color: [1.0, 0.56, 0.22], intensity: 10, role: "exterior" },
  gate_street_lamp: { color: [1.0, 0.60, 0.24], intensity: 22, role: "exterior" },
  station_interior_warm: { color: [1.0, 0.66, 0.30], intensity: 32, role: "interior" },
  tower_cab_interior_warm: { color: [1.0, 0.72, 0.36], intensity: 28, role: "interior" }
};

function mountPhysicalLights(anchors: readonly LightAnchorSpec[]): void {
  for (const a of anchors) {
    const tuned = CINEMATIC_LIGHT_TUNING[a.id];
    const color = tuned?.color ?? a.color;
    const role = tuned?.role ?? (a.id.includes("interior") ? "interior" : "exterior");
    if (a.type === "spot") {
      const spot = new SpotLight();
      spot.name = a.id;
      spot.position.set(a.pos[0], a.pos[1], a.pos[2]);
      if (a.target) {
        spot.lookAt({ x: a.target[0], y: a.target[1], z: a.target[2] });
      }
      const baseIntensity = tuned?.intensity ?? a.intensity;
      spot.color.set(color[0], color[1], color[2], 1.0);
      spot.intensity = baseIntensity;
      spot.distance = a.range;
      spot.angle = ((a.angleDeg ?? 55) * Math.PI) / 180;
      spot.penumbra = 0.56;
      spot.casts_shadow = Boolean(a.castShadow);
      spot.updateMatrices();
      scene.add(spot);
      mountedLights.push({ light: spot, baseIntensity, baseShadow: Boolean(a.castShadow), role });
    } else {
      const pt = new PointLight();
      pt.name = a.id;
      const wallOffsetZ = a.id === "entry_wall_lamp" ? 0.55 : a.id === "garage_security_light" ? 0.35 : 0;
      const gainTrim = a.id === "entry_wall_lamp" ? 0.42 : a.id === "garage_security_light" ? 0.58 : 1.0;
      const finalBase = tuned?.intensity ?? a.intensity * gainTrim;
      pt.position.set(a.pos[0], a.pos[1], a.pos[2] + wallOffsetZ);
      pt.color.set(color[0], color[1], color[2], 1.0);
      pt.intensity = finalBase;
      pt.distance = a.range;
      pt.casts_shadow = Boolean(a.castShadow);
      pt.updateMatrices();
      scene.add(pt);
      mountedLights.push({ light: pt, baseIntensity: finalBase, baseShadow: Boolean(a.castShadow), role });
    }
  }
}

function report(): Record<string, unknown> {
  const wSnap = scene.weather.snapshot();
  const st = frontierMeta?.stats;
  const initEv = renderer?.device ? renderer.initializationEvidence(scene) : null;
  const pipeEv = renderer?.device ? renderer.pipelinePreparationEvidence() : null;
  return {
    schema: "procedural-frontier-hybrid-v3",
    mode: "scheme-a-plus-b-hybrid-tier1-fastboot",
    seed: frontierMeta?.seed ?? liveGrassSeed,
    releaseId: frontierMeta?.releaseId ?? "",
    ready,
    closed,
    failure,
    errors: [...errors],
    elapsedMs: Number((performance.now() - startedAt).toFixed(1)),
    firstFrameMs: firstFrameMs !== null ? Number(firstFrameMs.toFixed(1)) : null,
    firstFullMaterialCompletedAtMs: initEv?.firstFullMaterialCompletedAtMs ?? null,
    bootMs: bootMs !== null ? Number(bootMs.toFixed(1)) : null,
    impostorUploadMs: Number(impostorUploadMs.toFixed(1)),
    groundCoverSetupMs: Number(groundCoverSetupMs.toFixed(1)),
    lastRescatterMs: Number(lastRescatterMs.toFixed(1)),
    fps: Number(smoothedFps.toFixed(1)),
    frameCount: renderer?.frame_count ?? 0,
    viewpoint: selectedViewpoint,
    weather: wSnap.preset,
    timeOfDay: Number(wSnap.astronomy.timeOfDay.toFixed(2)),
    models: st?.models ?? 0,
    placements: st?.placements ?? 0,
    trees: st?.trees ?? 0,
    shrubs: st?.shrubs ?? 0,
    boulders: st?.boulders ?? 0,
    cliffs: st?.cliffs ?? 0,
    bakedImpostors: bakedImpostorCount,
    groundCoverLayers: scene.groundCoverLayers.filter((l) => l.enabled).length,
    rawSourceMiB: st?.rawSourceMiB ?? 0,
    cookedReleaseMiB: st?.cookedReleaseMiB ?? 0,
    compressionRatio: st?.compressionRatio ?? 1,
    terrainSplatApplied,
    localLights: mountedLights.length,
    bootstrapShading: initEv?.bootstrapShading ?? true,
    streaming: initEv?.streaming ?? null,
    pipelines: pipeEv
      ? {
          completed: pipeEv.completed,
          active: pipeEv.active,
          queued: pipeEv.queued,
          concurrency: pipeEv.concurrency,
          activeLabel: pipeEv.activeLabel,
          activeElapsedMs: Number(pipeEv.activeElapsedMs.toFixed(0)),
          compileMs: Number(pipeEv.compileMs.toFixed(1)),
          slowest: [...pipeEv.compilations]
            .sort((a, b) => b.durationMs - a.durationMs)
            .slice(0, 10)
            .map((c) => ({ label: c.label, ms: Number(c.durationMs.toFixed(0)) }))
        }
      : null
  };
}

const performanceCapture = createPerformanceCapture({
  getRenderer: () => renderer,
  isReady: () => ready,
  isDisposed: () => closed,
  hasFailed: () => failure !== null,
  report,
  isPlaying: () => weatherPlaying,
  timeSeconds: () => scene.weather.snapshot().timeSeconds,
  cloudsEnabled: () => scene.weather.snapshot().controls.cloudsEnabled
});

async function releaseScene(): Promise<void> {
  if (closed) return;
  closed = true;
  abort.abort();
  cancelAnimationFrame(frameId);
  loader.cancel();
  disposeDevTools?.();
  await cooked?.dispose();
  renderer?.destroy();
  renderer = undefined;
}

function setupPanel(): void {
  // 1. Mount the canonical 8-category Bistro-parity EEngine library panel:
  //    场景 / 相机 / 环境 / 光照(VSM·XeGTAO·SSSR·GI·BendSSS) / 后处理(输出·曝光·L0-L3含GT7) / 几何(LOD·HZB·Impostor) / 性能 / 诊断
  //    Every effect — including initially OFF effects like GI, Froxel Fog, Light Shafts, Rain/Snow, DoF, Motion Blur, Lens Flare —
  //    is exposed with full live toggles & sliders.
  mountLibraryPanel({
    id: "procedural-frontier",
    panel,
    renderer: () => renderer,
    scene: () => scene,
    camera,
    controls: () => (navMode === "walk" ? walk : orbit),
    canvas,
    modules: ["vsm", "ao", "sssr", "gi"],
    physicalSky: true,
    nativeBaseline: false,
    toneMapping: "engine",
    cameraPresets: {
      label: "精选电影机位",
      choices: viewpoints.map((v) => ({ value: v.id, label: v.label })),
      read: () => selectedViewpoint,
      write: (v) => setViewpoint(v as ViewpointId)
    },
    postProcess: {
      onControllerReady: (ctrl) => {
        ctrl.setPresetId("default");
      }
    },
    weather: {
      onWeatherChange: () => {
        syncLocalLightsWithWeather();
      },
      onPresetSelect: (preset) => {
        if (preset in FRONTIER_WEATHERS) {
          selectedWeather = preset as FrontierWeatherId;
        }
        syncLocalLightsWithWeather();
      },
      onResetPreset: () => {
        setWeather(selectedWeather);
      },
      onControllerReady: (ctrl) => {
        weatherPanelCtrl = ctrl;
      }
    },
    resetCamera: () => setViewpoint(selectedViewpoint),
    release: releaseScene,
    report,
    framing: () => ({ center: [0, 8, 0], radius: 115 })
  });

  panel.metric("FPS", () => (smoothedFps > 0 ? smoothedFps.toFixed(1) : "—"));
  panel.metric("资产压缩", () =>
    frontierMeta ? `${frontierMeta.stats.cookedReleaseMiB} MiB (${frontierMeta.stats.compressionRatio}×)` : "—"
  );
  panel.metric("实例数量", () => (frontierMeta ? String(frontierMeta.stats.placements) : "—"));
  panel.metric("整树Impostor", () => `${bakedImpostorCount} 树种`);

  panel.headerAction("截图 PNG", () => {
    canvas.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `procedural-frontier-${selectedViewpoint}-${selectedWeather}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    });
  });

  // ── 场景 → 导演台（与 Bistro 酒馆对齐） ──
  const directorFolder = panel.group("场景", "导演台", true);
  const wOpts: Record<string, string> = {};
  for (const w of Object.values(FRONTIER_WEATHERS)) wOpts[w.label] = w.id;
  panel.bind(directorFolder, {
    label: "林地气象预设",
    read: () => selectedWeather,
    write: (v) => setWeather(v as FrontierWeatherId),
    options: { options: wOpts }
  });
  panel.bind(directorFolder, {
    label: "画质档位",
    read: () => activeQualityTier,
    write: (v) => applyQualityTier(v as FrontierQualityTier),
    options: {
      options: {
        "流畅高帧 (0.80× FSR3 · Perf GI · 默认)": "balanced",
        "极清全特效 (1.0× FSR3 · Quality GI · Full SSSR)": "ultra"
      }
    }
  });
  panel.bind(directorFolder, {
    label: "漫游方式",
    read: () => navMode,
    write: (v) => setNavMode(v as NavMode),
    options: { options: { "自由穿行 (WASD 默认)": "walk", "环绕观察 (Orbit)": "orbit" } }
  });
  panel.bind(directorFolder, {
    label: "天气风场播放",
    read: () => weatherPlaying,
    write: (v) => {
      weatherPlaying = Boolean(v);
    }
  });

  // ── 相机 → 漫游模式切换（紧跟在自由穿行滑块下方） ──
  const navFolder = panel.group("相机", "导航与机位", true);
  panel.bind(navFolder, {
    label: "漫游方式",
    read: () => navMode,
    write: (v) => setNavMode(v as NavMode),
    options: { options: { "自由穿行 (WASD)": "walk", "环绕观察 (Orbit)": "orbit" } }
  });

  // ── 光照 → 前哨站局部灯具（与 Bistro 巴黎街灯对齐） ──
  const lightsFolder = panel.group("光照", "前哨站局部灯具", false);
  panel.bind(lightsFolder, {
    label: "灯具开关策略",
    read: () => localLightMode,
    write: (v) => {
      localLightMode = v as FrontierLightMode;
      syncLocalLightsWithWeather();
      panel.invalidate();
    },
    options: {
      options: {
        "自动随昼夜点亮": "auto",
        "常开 (On)": "on",
        "常关 (Off)": "off"
      }
    }
  });
  panel.bind(lightsFolder, {
    label: "灯具亮度倍率",
    read: () => localLightMultiplier,
    write: (v) => {
      localLightMultiplier = v;
      syncLocalLightsWithWeather();
    },
    options: { min: 0, max: 3.0, step: 0.05 }
  });
  panel.bind(lightsFolder, {
    label: "局部灯具投影",
    read: () => localLightShadowsEnabled,
    write: (v) => {
      localLightShadowsEnabled = Boolean(v);
      syncLocalLightsWithWeather();
    }
  });

  // ── 场景 → 通道 B 实时程序化地被（总开关 + 4 分组开关 + 密度/视距/重算） ──
  const ecoFolder = panel.group("场景", "通道 B 实时程序化地被", true);
  panel.bind(ecoFolder, {
    label: "启用程序化 3D 地被",
    read: () => gcMasterEnabled,
    write: (v) => {
      gcMasterEnabled = Boolean(v);
      syncGroundCoverVisibility();
      panel.invalidate();
    }
  });
  for (const [key, label] of [
    ["meadow", "草甸曲叶草海"],
    ["fern", "林缘 3D 蕨类"],
    ["moss", "苔藓地被"],
    ["litter", "枯枝落叶碎屑"]
  ] as const) {
    panel.bind(ecoFolder, {
      label,
      read: () => gcGroupEnabled[key],
      write: (v) => {
        gcGroupEnabled[key] = Boolean(v);
        syncGroundCoverVisibility();
      },
      disabled: () => !gcMasterEnabled
    });
  }
  panel.bind(ecoFolder, {
    label: "草甸密度",
    read: () => liveMeadowDensity,
    write: (v) => {
      liveMeadowDensity = v;
      rebuildLiveGroundCoverSurface(512);
    },
    disabled: () => !gcMasterEnabled,
    options: { min: 0, max: 1.5, step: 0.05 }
  });
  panel.bind(ecoFolder, {
    label: "林缘蕨类密度",
    read: () => liveFernDensity,
    write: (v) => {
      liveFernDensity = v;
      rebuildLiveGroundCoverSurface(512);
    },
    disabled: () => !gcMasterEnabled,
    options: { min: 0, max: 1.5, step: 0.05 }
  });
  panel.bind(ecoFolder, {
    label: "苔藓密度",
    read: () => liveMossDensity,
    write: (v) => {
      liveMossDensity = v;
      rebuildLiveGroundCoverSurface(512);
    },
    disabled: () => !gcMasterEnabled,
    options: { min: 0, max: 1.5, step: 0.05 }
  });
  panel.bind(ecoFolder, {
    label: "叶片次表面透射",
    read: () => needleTranslucencyWeight,
    write: (v) => {
      needleTranslucencyWeight = v;
      for (const m of foliageMaterials) m.translucency_weight = v;
    },
    options: { min: 0, max: 1, step: 0.05 }
  });
  panel.bind(ecoFolder, {
    label: "地被视距倍率",
    read: () => gcDistanceScale,
    write: (v) => {
      gcDistanceScale = v;
      for (const entries of Object.values(gcGroups)) {
        for (const e of entries) {
          e.layer.maxDistance = Math.max(10, e.baseMaxDistance * v);
          e.layer.fadeStartDistance = Math.max(6, e.baseFadeStart * v);
        }
      }
    },
    disabled: () => !gcMasterEnabled,
    options: { min: 0.5, max: 1.5, step: 0.05 }
  });
  panel.bind(ecoFolder, {
    label: "地被密度倍率",
    read: () => gcDensityScale,
    write: (v) => {
      gcDensityScale = v;
      const invSqrt = 1 / Math.sqrt(Math.max(0.25, v));
      for (const entries of Object.values(gcGroups)) {
        for (const e of entries) e.layer.cellSize = Math.max(0.11, e.baseCellSize * invSqrt);
      }
    },
    disabled: () => !gcMasterEnabled,
    options: { min: 0.5, max: 1.5, step: 0.05 }
  });
  panel.action(ecoFolder, "随机新种子重算地被分布", () => {
    liveGrassSeed = 1 + Math.floor(Math.random() * 9998);
    rebuildLiveGroundCoverSurface(512);
  });

  // ── 诊断 → 方案 A+B 管线指标 ──
  const diagFolder = panel.group("诊断", "方案 A+B 管线指标", false);
  statusPre = document.createElement("pre");
  statusPre.className = "pf-status-pre";
  statusPre.textContent = "等待资产加载…";
  panel.content(diagFolder, statusPre);
  panel.onRefresh(
    () => {
      if (statusPre) statusPre.textContent = JSON.stringify(report(), null, 2);
    },
    { folder: diagFolder, intervalMs: 1000 }
  );

  // Open on "场景 -> 导演台" matching Bistro's smoked-glass director deck
  panel.open(directorFolder);
}

async function boot(): Promise<void> {
  const initialAo = query.get("ao") !== "0";
  const initialSssr = query.get("sssr") === "1";
  const initialGi = query.get("gi") !== "0";
  const initialFsr3 = query.get("fsr3") !== "0";
  const initialSse = Number(query.get("sse") ?? "2.2") || 2.2;

  const rawScale = Number(query.get("scale") ?? "0.90");
  const initialRenderScale = Number.isFinite(rawScale) && rawScale > 0.4 && rawScale <= 1 ? rawScale : 0.90;

  renderer = new Renderer({
    autoExposure: true,
    exposure: WEATHER_AUTO_EXPOSURE_SETTINGS,
    renderScale: initialRenderScale,
    enableVsm: true,
    imageTextureKernels: await exampleImageKernels(),
    enablePhysicalEnvironment: true,
    geometryResidency: {
      maxResidentBytes: 384 * 1024 * 1024,
      maxUploadBytes: 64 * 1024 * 1024
    },
    geometryProducts: {
      residency: {
        configuredCapacityBytes: 384 * 1024 * 1024,
        configuredBankBytes: 96 * 1024 * 1024
      }
    },
    ambientOcclusion: {
      ...AO_DEMO_PRESET,
      enabled: initialAo,
      strength: 1.0,
      radiusMeters: 1.25
    },
    screenSpaceReflections: { enabled: initialSssr, strength: 0.92, maxRoughness: 0.56, roughnessFadeEnd: 0.48 },
    globalIllumination: {
      ...globalIlluminationSettings,
      enabled: initialGi,
      profile: "performance",
      contactOcclusion: 0.5
    },
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });

  // Kick off ALL network fetches + AssetRelease catalog parsing immediately in parallel with WebGPU device init!
  const fetchJson = async <T>(file: string): Promise<T> => {
    const res = await fetch(new URL(file, COOKED_BASE), { signal: abort.signal });
    if (!res.ok) {
      throw new Error(
        `未找到离线烹饪资产 ${file} (HTTP ${res.status})，请先执行 npm --prefix examples run prepare:procedural-frontier`
      );
    }
    return (await res.json()) as T;
  };
  const fetchBin = async (file: string): Promise<ArrayBuffer> => {
    const res = await fetch(new URL(file, COOKED_BASE), { signal: abort.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${file}`);
    return await res.arrayBuffer();
  };
  const preloadedRelease = loadAssetRelease(new URL("release.json", COOKED_BASE).href, abort.signal, undefined, {
    rangeConcurrency: 8,
    geometryMetadataBytes: 192 * 1024 * 1024
  });
  void preloadedRelease.catch(() => undefined);
  const offlineAssetsPromise = Promise.all([
    fetchJson<FrontierOfflineMeta>("frontier-offline-meta.json"),
    fetchJson<PrebakedImpostorAtlasMeta>("impostors-meta.json"),
    fetchBin("impostors-atlas.bin"),
    fetchJson<BakedGroundCoverMeta>("ground-cover-baked.json"),
    fetchBin("ground-cover-baked.bin")
  ]);
  void offlineAssetsPromise.catch(() => undefined);

  await loader.initialize(renderer, { context: canvas.getContext("webgpu")! });
  renderer.device.addEventListener("uncapturederror", (e) => fail(e.error));
  void renderer.device.lost.then((info) => {
    if (!closed) fail(new Error(`WebGPU 设备丢失：${info.message}`));
  });

  updateViewportSize();

  // Initial baseline GT7 Filmic grading (subsequently refined per-mood in setWeather)
  scene.postProcess.set(FRONTIER_WEATHERS.fairCumulus.postProcess);
  renderer.fsr3_enabled = initialFsr3;
  renderer.temporal_jitter_enabled = initialFsr3;
  renderer.bloom_enabled = scene.postProcess.bloom.enabled;
  renderer.lens_flare_enabled = scene.postProcess.lensFlare.enabled;
  renderer.setPhysicalClearSkyProbeSpacingMeters(300, 55);
  renderer.setVsmSettings({
    dirtyPageBudget: 96,
    shadowLodErrorTexels: 3.0,
    clipSelectionBias: 1.5,
    wpoDisableDistance: 48,
    separateStaticDynamicCache: true,
    alphaTestedShadowMaxDistance: 130,
    alphaTestedLodErrorScale: 3.2
  });
  renderer.packed_visibility_sse_threshold = initialSse;
  renderer.packed_visibility_motion_sse_scale = 1.15;

  // Optional PBR debug visualization override via `?debug=base-color|shading-normal|roughness`
  const debugMode = query.get("debug");
  if (debugMode && debugMode !== "none") {
    renderer.render_debug_view = debugMode as RenderDebugView;
  }

  disposeDevTools = await mountDemoDevTools(renderer);

  const [meta, impostorMeta, impostorBuf, gcMeta, gcBuf] = await loader.task(
    "assets",
    "并行拉取档位一极限资产目录、3 树种 WebP Impostor 与 3D 地被包",
    () => offlineAssetsPromise
  );
  if (closed) return;

  frontierMeta = meta;
  liveGrassSeed = meta.seed;
  viewpoints = meta.viewpoints;

  mountPhysicalLights(meta.lightAnchors);
  setupPanel();

  const initialWeather = resolveWeatherId(query.get("weather"));
  const initialCam = (query.get("camera") ?? query.get("view") ?? "hero-outpost") as ViewpointId;
  setWeather(initialWeather);
  setViewpoint(viewpoints.some((v) => v.id === initialCam) ? initialCam : "hero-outpost");

  await loader.task("materials", "并行解码 WebP 整树 Impostor 并挂载 8 层 3D PBR 地被", async () => {
    const tImp0 = performance.now();
    const px = impostorMeta.atlasSize * impostorMeta.atlasSize;
    const layers: PrebakedOctahedralImpostorLayer[] = await Promise.all(
      impostorMeta.layers.map(async (l) => {
        const [albImg, ndImg, ormImg, visImg, a1Img, a2Img] = await Promise.all([
          decodeOpaqueWebpRgba(impostorBuf, l.albedoRgbOffset!, l.albedoRgbBytes!),
          decodeOpaqueWebpRgba(impostorBuf, l.normalRgbOffset!, l.normalRgbBytes!),
          decodeOpaqueWebpRgba(impostorBuf, l.ormRgbOffset!, l.ormRgbBytes!),
          decodeOpaqueWebpRgba(impostorBuf, l.canopyVisRgbOffset!, l.canopyVisRgbBytes!),
          decodeOpaqueWebpRgba(impostorBuf, l.alphaPack1Offset!, l.alphaPack1Bytes!),
          decodeOpaqueWebpRgba(impostorBuf, l.alphaPack2Offset!, l.alphaPack2Bytes!)
        ]);
        const a1 = a1Img.data;
        const a2 = a2Img.data;
        for (let p = 0; p < px; p++) {
          const o = p * 4;
          albImg.data[o + 3] = a1[o]!;
          ndImg.data[o + 3] = a1[o + 1]!;
          ormImg.data[o + 3] = a1[o + 2]!;
          visImg.data[o + 3] = a2[o]!;
        }
        return {
          center: l.center,
          radius: l.radius,
          alphaCutoff: l.alphaCutoff,
          subsurfaceColor: l.subsurfaceColor,
          subsurfaceWeight: l.subsurfaceWeight,
          subsurfacePower: l.subsurfacePower,
          subsurfaceThickness: l.subsurfaceThickness,
          depthScale: l.depthScale,
          albedoAlphaMip0: albImg.data,
          normalDepthMip0: ndImg.data,
          ormSssMip0: ormImg.data,
          canopyVisMip0: visImg.data,
          ...(l.canopyVolumeOffset !== undefined && l.canopyVolumeBytes !== undefined
            ? { canopyVolumeWords: new Uint32Array(impostorBuf, l.canopyVolumeOffset, l.canopyVolumeBytes / 4) }
            : {})
        };
      })
    );
    const handles = renderer!.uploadPrebakedOctahedralImpostors({
      gridSize: impostorMeta.gridSize,
      cellSize: impostorMeta.cellSize,
      layers
    });
    bakedImpostorCount = handles.length;
    impostorUploadMs = performance.now() - tImp0;

    const tGc0 = performance.now();
    await mountPrebakedGroundCover(gcMeta, gcBuf);
    groundCoverSetupMs = performance.now() - tGc0;

    scene.impostorSwitchPixels = 68;
    scene.impostorHysteresis = 0.18;
    scene.minInstancePixels = 2.8;
    scene.contactShadows.enabled = "auto";
  });
  if (closed) return;

  const foliageMatSet = new Set<number>(meta.foliageMaterialIndices);
  const foliageSpecs = meta.foliageMaterialSpecs ?? {};
  const tIdx = meta.terrainMaterialIndices;
  const impostorByModel = new Map<number, CookedModelImpostorBinding>(
    Object.entries(meta.impostorByModel).map(([k, v]) => [Number(k), v])
  );
  const terrainMatsByKey = new Map<string, StandardMaterial>();
  let vistaDetailApplied = false;
  let waterGraphApplied = false;
  const tryWireTerrainDetailSplat = () => {
    const mainTerrainMat = terrainMatsByKey.get("main_terrain");
    const detMeadowMat = terrainMatsByKey.get("terrain_detail_meadow");
    const detForestMat = terrainMatsByKey.get("terrain_detail_forest");
    const detTrailMat = terrainMatsByKey.get("terrain_detail_trail");
    const detCliffMat = terrainMatsByKey.get("terrain_detail_cliff");
    const vistaMat = terrainMatsByKey.get("vista_cascade_mountains");
    const waterMat = terrainMatsByKey.get("mirror_lake_water");
    const needsCliff = tIdx?.detailCliff !== undefined;
    if (!terrainSplatApplied && mainTerrainMat && detMeadowMat && detForestMat && detTrailMat && (!needsCliff || detCliffMat)) {
      terrainSplatApplied = applyTerrainDetailSplatGraph(
        mainTerrainMat,
        detMeadowMat,
        detForestMat,
        detTrailMat,
        meta.terrainDetailMeans,
        detCliffMat
      );
    }
    if (!vistaDetailApplied && vistaMat && detCliffMat) {
      vistaDetailApplied = applyVistaMountainsAppearance(vistaMat, detCliffMat);
    }
    if (!waterGraphApplied && waterMat) {
      waterGraphApplied = applyMirrorLakeWaterAppearance(waterMat);
    }
  };

  cooked = await loadCookedScene(
    renderer,
    scene,
    COOKED_BASE,
    abort.signal,
    () => {},
    256 * 1024 * 1024,
    (materials, materialIndex) => {
      for (const mat of materials) {
        let terrainKey: string | null = null;
        if (materialIndex !== undefined && tIdx) {
          if (materialIndex === tIdx.main) terrainKey = "main_terrain";
          else if (materialIndex === tIdx.detailMeadow) terrainKey = "terrain_detail_meadow";
          else if (materialIndex === tIdx.detailForest) terrainKey = "terrain_detail_forest";
          else if (materialIndex === tIdx.detailTrail) terrainKey = "terrain_detail_trail";
          else if (materialIndex === tIdx.detailCliff) terrainKey = "terrain_detail_cliff";
          else if (materialIndex === tIdx.vistaMountains) terrainKey = "vista_cascade_mountains";
          else if (materialIndex === tIdx.mirrorLakeWater) terrainKey = "mirror_lake_water";
        } else if (
          mat.name === "main_terrain" ||
          mat.name === "terrain_detail_meadow" ||
          mat.name === "terrain_detail_forest" ||
          mat.name === "terrain_detail_trail" ||
          mat.name === "terrain_detail_cliff" ||
          mat.name === "vista_cascade_mountains" ||
          mat.name === "mirror_lake_water"
        ) {
          terrainKey = mat.name;
        }
        if (terrainKey) {
          if (terrainKey === "main_terrain") {
            mat.draw_side = DrawSide.Double;
          }
          terrainMatsByKey.set(terrainKey, mat);
        }
      }
      tryWireTerrainDetailSplat();

      if (materialIndex === undefined || !foliageMatSet.has(materialIndex)) return;
      const spec = foliageSpecs[String(materialIndex)];
      for (const mat of materials) {
        const sssC = spec?.sssColor ?? [0.36, 0.64, 0.14];
        mat.translucency_color.set(sssC[0], sssC[1], sssC[2], 1);
        mat.translucency_weight = spec?.sssWeight ?? needleTranslucencyWeight;
        mat.subsurface_power = 6.5;
        mat.subsurface_thickness = 0.30;
        mat.wind_strength = spec?.windStrength ?? 0.30;
        mat.wind_flutter = spec?.windFlutter ?? 0.16;
        foliageMaterials.add(mat);
      }
    },
    undefined,
    camera,
    impostorByModel,
    { geometryMetadataBytes: 192 * 1024 * 1024 },
    preloadedRelease
  );
  if (closed) {
    await cooked.dispose();
    return;
  }
  tryWireTerrainDetailSplat();
  const hudHidden = query.get("hud") === "0";
  document.body.classList.toggle("pf-hud-hidden", hudHidden);
  if (hudHidden) {
    panel.setCollapsed(true);
  }
  panel.setEnabled(!hudHidden);

  pacing = new ExampleFramePacing(
    "interactive",
    (delta) => {
      if (walk.enabled) walk.update(delta);
      else orbit.update(delta);
      camera.update();
      if (weatherPlaying) {
        weatherPanelCtrl?.tick(delta);
        scene.weather.update(delta);
      }
    },
    (now, delta) => {
      if (!renderer || closed || failure) return false;
      const before = renderer.frame_count;
      const at = performance.now();
      renderer.render(scene, camera, delta);
      performanceCapture.record(now, at, performance.now() - at, before, renderer.frame_count);
      return renderer.frame_count > before;
    }
  );

  renderer.onFrameAvailable.add(() => {
    try { pacing?.ready(performance.now()); } catch (e) { fail(e); }
  });
  renderer.onFrameFinished.add(() => {
    const now = performance.now();
    pacing?.submitted(now);
    if (firstFrameMs === null) {
      firstFrameMs = now - startedAt;
      panel.invalidate();
    }
    if (lastFrameAt > 0) {
      const dt = Math.max(0.5, now - lastFrameAt);
      const instant = 1000 / dt;
      smoothedFps = smoothedFps > 0 ? smoothedFps * 0.9 + instant * 0.1 : instant;
    }
    lastFrameAt = now;
    if (
      !ready &&
      renderer?.device &&
      renderer.initializationEvidence(scene).firstFullMaterialCompletedAtMs != null &&
      (renderer.initializationEvidence(scene).streaming?.remainingModels ?? 0) === 0
    ) {
      ready = true;
      bootMs = now - startedAt;
      panel.invalidate();
    }
  });

  updateViewportSize();
  const animate = (now: number) => {
    if (closed) return;
    try { pacing?.raf(now); } catch (e) { fail(e); }
    frameId = requestAnimationFrame(animate);
  };
  frameId = requestAnimationFrame(animate);
}

let frameId = 0;

window.addEventListener("resize", updateViewportSize);
window.addEventListener("keydown", (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
  const idx = Number(e.key);
  if (idx >= 1 && idx <= viewpoints.length) {
    setViewpoint(viewpoints[idx - 1]!.id);
    return;
  }
  if (e.code === "Space") {
    e.preventDefault();
    weatherPlaying = !weatherPlaying;
    panel.invalidate();
  } else if (e.key === "h" || e.key === "H") {
    document.body.classList.toggle("pf-hud-hidden");
  }
});

window.addEventListener("beforeunload", () => {
  closed = true;
  abort.abort();
  cancelAnimationFrame(frameId);
  loader.cancel();
  disposeDevTools?.();
  void cooked?.dispose();
  renderer?.destroy();
});

Object.assign(window, {
  __proceduralFrontier: {
    report,
    setViewpoint,
    setWeather,
    setCameraPose,
    setDebugMode: (mode: string) => {
      if (renderer) {
        renderer.render_debug_view = mode as RenderDebugView;
        renderer.invalidateTemporalHistory();
      }
    },
    hideHud: (hide: boolean) => {
      document.body.classList.toggle("pf-hud-hidden", hide);
      panel.setCollapsed(true);
      panel.setEnabled(!hide);
    },
    performanceCapture
  },
  __examplePerformance: performanceCapture
});

boot().catch(fail);

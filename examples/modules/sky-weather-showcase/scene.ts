import {
  BoxGeometry,
  Mesh,
  PointLight,
  Scene,
  StandardMaterial,
  type CloudQuality,
  type ParticipatingMediaVolume
} from "../../../engine/src/index.ts";
import type { FroxelFogQuality } from "../../../engine/src/scene/Scene.ts";
import {
  LAKE_ELEVATION,
  LOOKOUT_ELEVATION,
  buildErodedAlpineTerrain
} from "./terrain.ts";
import { createShowcaseTextures, type MaterialTextureSet } from "./textures.ts";

export type Vec3 = readonly [number, number, number];

export interface ShowcaseRuntimeState {
  sunAzimuthDeg: number;
  sunElevationDeg: number;
  sunStrength: number;
  hazeScale: number;
  ozoneScale: number;
  rayleighScale: number;
  moonAzimuthDeg: number;
  moonElevationDeg: number;
  moonIntensity: number;
  starIntensity: number;
  skyLuminanceScale: number;
  exposure: number;
  bloom: boolean;
  fogEnabled: boolean;
  froxelEnabled: boolean;
  froxelQuality: FroxelFogQuality;
  visibilityKm: number;
  baseHeight: number;
  heightFalloff: number;
  secondDensity: number;
  secondBaseHeight: number;
  secondHeightFalloff: number;
  phaseG: number;
  noiseStrength: number;
  noiseScale: number;
  temporalBlend: number;
  fogShadows: boolean;
  fogLocalLights: boolean;
  localVolumesEnabled: boolean;
  skyContribution: number;
  lightShaftsEnabled: boolean;
  lightShaftsIntensity: number;
  lightShaftsDecay: number;
  lightShaftsDensity: number;
  windDirectionDeg: number;
  windSpeed: number;
  windGust: number;
  cloudsEnabled: boolean;
  cloudQuality: CloudQuality;
  cloudCoverage: number;
  cloudType: number;
  cirrusCoverage: number;
  cloudBaseAltitude: number;
  cloudThickness: number;
  cloudDensityScale: number;
  lanternIntensity: number;
}

export interface ShowcaseWorld {
  readonly scene: Scene;
  readonly state: ShowcaseRuntimeState;
  readonly applyAll: () => void;
  readonly updateDynamic: (timeSeconds: number) => void;
}

const BASE_RAYLEIGH: Vec3 = [0.005802, 0.013558, 0.0331];
const BASE_MIE_SCAT: Vec3 = [0.003996, 0.003996, 0.003996];
const BASE_MIE_EXT: Vec3 = [0.00444, 0.00444, 0.00444];
const BASE_OZONE: Vec3 = [0.00065, 0.001881, 0.000085];
const BALANCED_SUN_IRRADIANCE: Vec3 = [1.474, 1.8504, 1.91198];

function makePbrMaterial(
  name: string,
  maps: MaterialTextureSet,
  tint: Vec3,
  uvScale: readonly [number, number],
  roughness = 0.85,
  metallic = 0.0
): StandardMaterial {
  const mat = new StandardMaterial();
  mat.name = name;
  mat.diffuse_color.set(tint[0], tint[1], tint[2], 1.0);
  mat.roughness_factor = roughness;
  mat.metallic_factor = metallic;
  mat.texture_albedo = maps.albedo;
  mat.texture_normal = maps.normal;
  mat.texture_orm = maps.orm;
  mat.base_color_uv_scale = [uvScale[0], uvScale[1]];
  mat.normal_uv_scale = [uvScale[0], uvScale[1]];
  mat.orm_uv_scale = [uvScale[0], uvScale[1]];
  return mat;
}

function makeSolidMaterial(name: string, rgb: Vec3, roughness: number, metallic: number): StandardMaterial {
  const mat = new StandardMaterial();
  mat.name = name;
  mat.diffuse_color.set(rgb[0], rgb[1], rgb[2], 1.0);
  mat.roughness_factor = roughness;
  mat.metallic_factor = metallic;
  return mat;
}

function addBox(
  scene: Scene,
  unitBox: BoxGeometry,
  mat: StandardMaterial,
  name: string,
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
  castShadow = true
): Mesh {
  const mesh = Mesh.from(unitBox, mat);
  mesh.name = name;
  mesh.position.set(cx, cy, cz);
  mesh.localTransform.scale.set(sx, sy, sz);
  mesh.castShadow = castShadow;
  mesh.receiveShadow = true;
  mesh.updateMatrices();
  scene.add(mesh);
  return mesh;
}

export function createHighlandSanctuaryWorld(): ShowcaseWorld {
  const scene = new Scene();
  const tex = createShowcaseTextures();
  const unitBox = new BoxGeometry(1, 1, 1);
  const Y = LOOKOUT_ELEVATION;

  // 1. Open Coastal Headlands & Distant Islands (leaves 65-70% of viewport open to sky & horizon)
  const terrain = buildErodedAlpineTerrain();
  const terrainMat = new StandardMaterial();
  terrainMat.name = "Coastal Basalt Terrain";
  terrainMat.diffuse_color.set(1, 1, 1, 1);
  terrainMat.roughness_factor = 1.0;
  terrainMat.metallic_factor = 0.0;
  terrainMat.texture_albedo = terrain.albedoMap;
  terrainMat.texture_normal = terrain.normalMap;
  terrainMat.texture_orm = terrain.ormMap;
  const terrainMesh = Mesh.from(terrain.geometry, terrainMat);
  terrainMesh.name = "Coastal Headlands";
  terrainMesh.castShadow = true;
  terrainMesh.receiveShadow = true;
  terrainMesh.updateMatrices();
  scene.add(terrainMesh);

  // 2. Expansive Coastal Horizon Ocean (16 km x 16 km) with multi-octave wind swells & capillary ripples
  const oceanMat = makePbrMaterial("Horizon Ocean", tex.oceanWater, [1.0, 1.0, 1.0], [260, 260], 1.0, 0.0);
  addBox(scene, unitBox, oceanMat, "Horizon Ocean", 0, LAKE_ELEVATION - 0.5, -5500, 16000, 1.0, 16000, false);

  // 3. Minimalist Architectural Cliffside Observatory (Tadao Ando style basalt + architectural concrete)
  const basaltMat = makePbrMaterial("Honed Basalt Deck", tex.basaltDeck, [0.82, 0.83, 0.85], [4, 4], 0.78, 0.0);
  const stoneMat = makePbrMaterial("Architectural Concrete", tex.graniteRock, [0.58, 0.59, 0.61], [2, 2], 0.86, 0.0);
  const bronzeMat = makeSolidMaterial("Anodized Dark Bronze", [0.06, 0.056, 0.052], 0.34, 0.88);
  const poolMat = makePbrMaterial("Infinity Reflecting Pool", tex.poolWater, [1.0, 1.0, 1.0], [4, 2], 1.0, 0.0);

  // Cliff plinth & main terrace deck (plinth top sits cleanly beneath deck at Y - 0.25 to avoid coplanar z-fighting)
  addBox(scene, unitBox, stoneMat, "Cliff Plinth", 0, Y - 6.25, 0, 26, 12.0, 22, true);
  addBox(scene, unitBox, basaltMat, "Main Terrace Deck", 0, Y - 0.25, 0, 24, 0.5, 20, true);

  // Shallow infinity reflecting pool on the forward edge (catches sky & cloud reflection up close)
  addBox(scene, unitBox, poolMat, "Reflecting Pool", -1.5, Y + 0.02, -6.2, 15.0, 0.08, 5.2, false);
  addBox(scene, unitBox, basaltMat, "Pool Coping Front", -1.5, Y + 0.12, -9.0, 15.6, 0.24, 0.45, false);

  // Minimalist Eastern Colonnade (6 tall stone monolith pillars + louvered canopy for crisp VSM Froxel God Rays)
  const colX = 8.4;
  const colH = 5.4;
  for (let i = 0; i < 6; i++) {
    const pz = 7.2 - i * 3.0;
    addBox(scene, unitBox, stoneMat, `Colonnade Pillar ${i}`, colX, Y + colH * 0.5, pz, 0.52, colH, 0.52, true);
  }
  // Longitudinal beam & architectural sun louvers overhead
  addBox(scene, unitBox, stoneMat, "Colonnade Beam Outer", colX, Y + colH + 0.22, -0.3, 0.68, 0.44, 16.4, true);
  addBox(scene, unitBox, stoneMat, "Colonnade Beam Inner", colX - 4.2, Y + colH + 0.22, -0.3, 0.52, 0.44, 16.4, true);
  for (let i = 0; i < 12; i++) {
    const lz = 7.0 - i * 1.32;
    addBox(scene, unitBox, bronzeMat, `Canopy Louver ${i}`, colX - 2.1, Y + colH + 0.32, lz, 4.4, 0.14, 0.16, true);
  }
  // Low minimalist parapet bench along the west terrace edge
  addBox(scene, unitBox, stoneMat, "West Parapet", -11.4, Y + 0.45, 0.5, 0.45, 0.9, 17.0, true);

  // 4. Two Warm Recessed Architectural Stone Lanterns (for dusk/night Froxel local-light glow)
  const lanterns: PointLight[] = [];
  const lanternCoords: readonly Vec3[] = [
    [colX - 1.1, Y + 0.95, 5.8],
    [colX - 1.1, Y + 0.95, -5.8]
  ];
  for (let i = 0; i < lanternCoords.length; i++) {
    const [lx, ly, lz] = lanternCoords[i]!;
    addBox(scene, unitBox, bronzeMat, `Lantern Pedestal ${i}`, lx, Y + 0.35, lz, 0.32, 0.7, 0.32, true);
    const pt = new PointLight();
    pt.position.set(lx, ly + 0.25, lz);
    pt.color.set(1.0, 0.62, 0.28);
    pt.intensity = 3.0;
    pt.distance = 28.0;
    pt.updateMatrices();
    scene.add(pt);
    lanterns.push(pt);
  }

  // Subtle low coastal mist volume hovering over the sea in front of the cliff
  const coastalMist: ParticipatingMediaVolume = {
    transform: {
      matrix: new Float32Array([
        180, 0, 0, 0,
        0, 14, 0, 0,
        0, 0, 110, 0,
        0, 8, -110, 1
      ])
    },
    particle_spec: {
      scattering: [0.0009, 0.00095, 0.001],
      extinction: [0.001, 0.001, 0.001],
      radius: 0.00001,
      g: 0.68
    },
    fade_distance: 0.5,
    density: 0.008
  };
  let volumesAttached = false;

  const state: ShowcaseRuntimeState = {
    sunAzimuthDeg: 138,
    sunElevationDeg: 7.5,
    sunStrength: 1.8,
    hazeScale: 1.15,
    ozoneScale: 1.2,
    rayleighScale: 1.0,
    moonAzimuthDeg: 158,
    moonElevationDeg: 22.0,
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
    cloudCoverage: 0.55,
    cloudType: 0.62,
    cirrusCoverage: 0.35,
    cloudBaseAltitude: 1200,
    cloudThickness: 2400,
    cloudDensityScale: 0.068,
    lanternIntensity: 3.0
  };

  function applyAll(): void {
    const env = scene.physical_environment;
    env.setSource("physical");
    env.setSolarEnabled(true);
    env.setSkyLuminanceScale(state.skyLuminanceScale);
    env.aerialPerspectiveEnabled = true;

    // W3-R WickedEngine + sebh energy-conserving dual-layer volumetric clouds
    env.weather.configure({
      enabled: state.cloudsEnabled,
      quality: state.cloudQuality,
      coverage: state.cloudCoverage,
      cloudType: state.cloudType,
      cirrusCoverage: state.cirrusCoverage,
      cloudBaseAltitude: state.cloudBaseAltitude,
      cloudThickness: state.cloudThickness,
      densityScale: state.cloudDensityScale,
      shapeScale: 3400,
      detailScale: 620,
      erosionStrength: 0.68,
      curlStrength: 0.48,
      phaseG: 0.76,
      silverLiningBoost: 0.0,
      multiScatterBoost: 0.78,
      multiScatterExtinction: 0.22,
      ambientGroundMultiplier: 0.38,
      groundBounceScale: 1.0,
      selfShadowDistance: 2800,
      weatherTileMeters: 38000
    });

    const sAz = (state.sunAzimuthDeg * Math.PI) / 180;
    const sEl = (state.sunElevationDeg * Math.PI) / 180;
    env.setSun(
      [Math.sin(sAz) * Math.cos(sEl), Math.sin(sEl), Math.cos(sAz) * Math.cos(sEl)],
      [
        BALANCED_SUN_IRRADIANCE[0] * state.sunStrength,
        BALANCED_SUN_IRRADIANCE[1] * state.sunStrength,
        BALANCED_SUN_IRRADIANCE[2] * state.sunStrength
      ]
    );

    env.setOpticalProfile({
      rayleighScattering: [
        BASE_RAYLEIGH[0] * state.rayleighScale,
        BASE_RAYLEIGH[1] * state.rayleighScale,
        BASE_RAYLEIGH[2] * state.rayleighScale
      ],
      mieScattering: [
        BASE_MIE_SCAT[0] * state.hazeScale,
        BASE_MIE_SCAT[1] * state.hazeScale,
        BASE_MIE_SCAT[2] * state.hazeScale
      ],
      mieExtinction: [
        BASE_MIE_EXT[0] * state.hazeScale,
        BASE_MIE_EXT[1] * state.hazeScale,
        BASE_MIE_EXT[2] * state.hazeScale
      ],
      ozoneAbsorption: [
        BASE_OZONE[0] * state.ozoneScale,
        BASE_OZONE[1] * state.ozoneScale,
        BASE_OZONE[2] * state.ozoneScale
      ],
      groundAlbedo: [0.09, 0.11, 0.13]
    });

    const mAz = (state.moonAzimuthDeg * Math.PI) / 180;
    const mEl = (state.moonElevationDeg * Math.PI) / 180;
    env.setCelestial({
      moonDirectionWorld: [Math.sin(mAz) * Math.cos(mEl), Math.sin(mEl), Math.cos(mAz) * Math.cos(mEl)],
      moonIntensity: state.moonIntensity,
      starIntensity: state.starIntensity
    });

    const wRad = (state.windDirectionDeg * Math.PI) / 180;
    env.setWind({
      direction: [Math.cos(wRad), Math.sin(wRad)],
      speedMetersPerSecond: state.windSpeed,
      gustStrength: state.windGust,
      gustFrequencyHz: 0.14
    });

    const beta = 3.912 / Math.max(state.visibilityKm * 1000, 120);
    scene.volumetrics.configureHeight({
      enabled: state.fogEnabled,
      froxelEnabled: state.froxelEnabled,
      froxelQuality: state.froxelQuality,
      froxelNear: 0.5,
      froxelMaxDistance: 300.0,
      scattering: [beta * 0.88, beta * 0.93, beta * 0.99],
      extinction: [beta, beta * 1.02, beta * 1.05],
      baseHeight: state.baseHeight,
      heightFalloff: state.heightFalloff,
      secondDensity: state.secondDensity,
      secondBaseHeight: state.secondBaseHeight,
      secondHeightFalloff: state.secondHeightFalloff,
      maxDistance: 16000,
      g: state.phaseG,
      noiseStrength: state.noiseStrength,
      noiseScale: state.noiseScale,
      temporalBlend: state.temporalBlend,
      solarLighting: true,
      shadows: state.fogShadows,
      localLighting: state.fogLocalLights,
      skyContribution: state.skyContribution
    });

    scene.volumetrics.configureLightShafts({
      enabled: state.lightShaftsEnabled,
      intensity: state.lightShaftsIntensity,
      decay: state.lightShaftsDecay,
      density: state.lightShaftsDensity,
      weight: 0.3
    });

    const wantVolumes = state.fogEnabled && state.froxelEnabled && state.localVolumesEnabled;
    if (wantVolumes !== volumesAttached) {
      if (wantVolumes) scene.volumetrics.add(coastalMist);
      else scene.volumetrics.remove(coastalMist);
      volumesAttached = wantVolumes;
    }

    for (const pt of lanterns) {
      pt.intensity = state.lanternIntensity;
    }
  }

  function updateDynamic(timeSeconds: number): void {
    scene.physical_environment.timeSeconds = timeSeconds;
  }

  applyAll();
  return { scene, state, applyAll, updateDynamic };
}

import {
  BoxGeometry,
  DrawSide,
  Mesh,
  PointLight,
  Scene,
  StandardMaterial,
  type ParticipatingMediaVolume
} from "../../../engine/src/index.ts";
import type { FroxelFogQuality } from "../../../engine/src/scene/Scene.ts";
import { createShowcaseTextures, type ProceduralPbrSet } from "./textures.ts";
import { buildSanctuaryTerrainGeometry, SANCTUARY_ELEVATION, sanctuaryTerrainHeight } from "./terrain.ts";

type Vec3 = readonly [number, number, number];

export interface ShowcaseRuntimeState {
  // W1 Atmosphere & Celestial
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
  // W2 Unified Three-Segment Fog & Global Wind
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
  // W2 Optional Distant Sun Light Shafts
  lightShaftsEnabled: boolean;
  lightShaftsIntensity: number;
  lightShaftsDecay: number;
  lightShaftsDensity: number;
  // W2 Global Wind Field
  windDirectionDeg: number;
  windSpeed: number;
  windGust: number;
  // Scene Lanterns
  lanternIntensity: number;
}

export interface ShowcaseWorld {
  readonly scene: Scene;
  readonly state: ShowcaseRuntimeState;
  readonly terrainHeight: (x: number, z: number) => number;
  readonly applyAll: () => void;
  readonly updateDynamic: (timeSeconds: number) => void;
}

function makePbrMaterial(
  name: string,
  tex: ProceduralPbrSet,
  tint: Vec3,
  uvScale: readonly [number, number],
  roughness = 1.0,
  metallic = 0.0
): StandardMaterial {
  const m = new StandardMaterial();
  m.name = name;
  m.diffuse_color.set(tint[0], tint[1], tint[2], 1);
  m.texture_albedo = tex.albedo;
  m.texture_normal = tex.normal;
  m.texture_orm = tex.orm;
  m.base_color_uv_scale = [uvScale[0], uvScale[1]];
  m.normal_uv_scale = [uvScale[0], uvScale[1]];
  m.orm_uv_scale = [uvScale[0], uvScale[1]];
  m.roughness_factor = roughness;
  m.metallic_factor = metallic;
  return m;
}

function makeSolidMaterial(name: string, color: Vec3, roughness: number, metallic = 0): StandardMaterial {
  const m = new StandardMaterial();
  m.name = name;
  m.diffuse_color.set(color[0], color[1], color[2], 1);
  m.roughness_factor = roughness;
  m.metallic_factor = metallic;
  return m;
}

function makeMatrix(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number): Float32Array {
  const m = new Float32Array(16);
  m[0] = sx;
  m[5] = sy;
  m[10] = sz;
  m[12] = cx;
  m[13] = cy;
  m[14] = cz;
  m[15] = 1;
  return m;
}

const BASE_RAYLEIGH: Vec3 = [0.005802, 0.013558, 0.0331];
const BASE_MIE_SCAT: Vec3 = [0.003996, 0.003996, 0.003996];
const BASE_MIE_EXT: Vec3 = [0.00444, 0.00444, 0.00444];
const BASE_OZONE: Vec3 = [0.00065, 0.001881, 0.000085];

export function createHighlandSanctuaryWorld(): ShowcaseWorld {
  const scene = new Scene();
  const tex = createShowcaseTextures();

  // 1. Multi-scale sculpted alpine terrain (promontory + gorge + 3 ridges + 2900m snow peaks)
  const terrainMat = makePbrMaterial("Alpine Multi-Biome Terrain", tex.terrainDetail, [1, 1, 1], [1, 1], 0.92, 0);
  const terrainGeom = buildSanctuaryTerrainGeometry(224);
  const terrainMesh = Mesh.from(terrainGeom, terrainMat);
  terrainMesh.name = "Alpine Terrain";
  terrainMesh.castShadow = true;
  terrainMesh.receiveShadow = true;
  terrainMesh.updateMatrices();
  scene.add(terrainMesh);

  // 2. Architectural materials (weathered basalt floor, carved limestone pillars, bronze, glass, brazier coals)
  const floorMat = makePbrMaterial("Basalt Flagstone Terrace", tex.flagstone, [1, 1, 1], [6, 5], 0.92, 0);
  const stepMat = makePbrMaterial("Basalt Steps", tex.flagstone, [0.88, 0.88, 0.9], [2, 1], 0.85, 0);
  const pillarMat = makePbrMaterial("Carved Granite Pillars", tex.carvedStone, [1.0, 0.98, 0.95], [1, 3], 0.92, 0);
  const beamMat = makePbrMaterial("Carved Architrave", tex.carvedStone, [0.85, 0.83, 0.8], [3, 1], 0.94, 0);
  const cliffWallMat = makePbrMaterial("Sanctuary Retaining Wall", tex.carvedStone, [0.58, 0.56, 0.54], [4, 2], 0.95, 0);
  const bronzeMat = makeSolidMaterial("Aged Patinated Bronze", [0.18, 0.14, 0.1], 0.34, 0.88);
  const obsidianMat = makeSolidMaterial("Polished Obsidian Plinth", [0.07, 0.08, 0.095], 0.16, 0.15);

  const glassMat = new StandardMaterial();
  glassMat.name = "Architectural Vista Glass";
  glassMat.diffuse_color.set(0.1, 0.16, 0.2, 0.22);
  glassMat.roughness_factor = 0.05;
  glassMat.metallic_factor = 0.08;
  glassMat.transparency_mode = 2;
  glassMat.draw_side = DrawSide.Double;

  const emberMat = new StandardMaterial();
  emberMat.name = "Brazier Glowing Coals";
  emberMat.diffuse_color.set(0.12, 0.04, 0.02, 1);
  emberMat.emissive_factor.set(0.9, 0.34, 0.06, 1);
  emberMat.roughness_factor = 0.85;

  const unitBox = new BoxGeometry(1, 1, 1);
  const y0 = SANCTUARY_ELEVATION;

  const addBox = (
    name: string,
    cx: number,
    cy: number,
    cz: number,
    sx: number,
    sy: number,
    sz: number,
    mat: StandardMaterial,
    castShadow = true
  ): Mesh => {
    const mesh = Mesh.from(unitBox, mat);
    mesh.name = name;
    mesh.position.set(cx, cy, cz);
    mesh.localTransform.scale.set(sx, sy, sz);
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    mesh.updateMatrices();
    scene.add(mesh);
    return mesh;
  };

  // Main Sanctuary Stone Terrace Deck (34m x 28m) + deep cliff retaining masonry base
  addBox("Terrace Deck", 0, y0 - 0.3, 0, 34, 0.6, 28, floorMat, true);
  addBox("Terrace Retaining Masonry", 0, y0 - 9.6, 0, 35.6, 18.0, 29.6, cliffWallMat, true);

  // Raised central dais & reflective obsidian water-mirror basin (future W7 puddle/ripple showcase + SSSR!)
  addBox("Central Dais Step", 0, y0 + 0.18, -2.5, 14.5, 0.36, 13.5, stepMat, true);
  addBox("Central Mirror Basin Rim N", 0, y0 + 0.45, -7.2, 8.8, 0.3, 0.5, beamMat, true);
  addBox("Central Mirror Basin Rim S", 0, y0 + 0.45, 2.2, 8.8, 0.3, 0.5, beamMat, true);
  addBox("Central Mirror Basin Rim W", -4.15, y0 + 0.45, -2.5, 0.5, 0.3, 8.9, beamMat, true);
  addBox("Central Mirror Basin Rim E", 4.15, y0 + 0.45, -2.5, 0.5, 0.3, 8.9, beamMat, true);
  addBox("Central Polished Reflection Pool", 0, y0 + 0.41, -2.5, 7.8, 0.12, 8.9, obsidianMat, false);

  // Open-sky Grand Colonnade Wings: West (x=-12) and East (x=+12) double-beam pergolas leaving the central
  // obsidian reflection pool & north alpine vista wide open to the sky!
  const pillarZs = [10.5, 6.2, 1.9, -2.4, -6.7, -11.0];
  for (const side of [-1, 1]) {
    const px = side * 12.0;
    const outerX = side * 15.6;
    const tag = side < 0 ? "West" : "East";
    for (let i = 0; i < pillarZs.length; i++) {
      const pz = pillarZs[i]!;
      addBox(`${tag} Pillar ${i} Base`, px, y0 + 0.4, pz, 1.7, 0.8, 1.7, stepMat, true);
      addBox(`${tag} Pillar ${i} Shaft`, px, y0 + 4.8, pz, 1.08, 8.0, 1.08, pillarMat, true);
      addBox(`${tag} Pillar ${i} Capital`, px, y0 + 9.05, pz, 1.68, 0.5, 1.68, beamMat, true);
    }
    // Longitudinal stone architraves along the inner colonnade & outer gallery edge
    addBox(`${tag} Inner Architrave`, px, y0 + 9.75, -0.25, 1.5, 0.85, 24.4, beamMat, true);
    addBox(`${tag} Outer Wall Pier S`, outerX, y0 + 4.8, 10.5, 1.1, 9.6, 1.6, pillarMat, true);
    addBox(`${tag} Outer Wall Pier M`, outerX, y0 + 4.8, 0.0, 1.1, 9.6, 1.6, pillarMat, true);
    addBox(`${tag} Outer Wall Pier N`, outerX, y0 + 4.8, -11.0, 1.1, 9.6, 1.6, pillarMat, true);
    addBox(`${tag} Outer Architrave`, outerX, y0 + 9.75, -0.25, 1.2, 0.85, 24.4, beamMat, true);
    // Overhead slatted stone pergola beams over each wing (carves razor-sharp VSM volumetric God Rays!)
    for (let z = -10.5; z <= 10.5; z += 1.9) {
      addBox(`${tag} Pergola Beam z=${z.toFixed(1)}`, side * 13.8, y0 + 10.3, z, 5.4, 0.55, 0.52, beamMat, true);
    }
    // Low side parapet wall
    addBox(`${tag} Parapet`, side * 16.0, y0 + 0.55, 0, 0.65, 1.1, 26.8, cliffWallMat, true);
  }

  // Sheltered Solid Rear Sanctuary Roof Canopy (z = +6.0 to +13.2) -> sheltered indoor/outdoor zone (ready for W5 rain occlusion!)
  addBox("Sanctuary Rear Roof Slab", 0, y0 + 10.25, 9.6, 26.4, 0.9, 7.6, beamMat, true);
  // Rear perforated stone screen piers
  for (let x = -10.0; x <= 10.0; x += 4.0) {
    if (Math.abs(x) < 1.0) continue;
    addBox(`Rear Pier x=${x}`, x, y0 + 4.9, 12.8, 1.3, 9.8, 1.15, pillarMat, true);
  }

  // Twin Open-Top Monumental North Vista Obelisk Pylons framing the wide V-shaped Alpine Pass (-Z)
  addBox("North Portal West Pylon", -7.2, y0 + 4.6, -12.6, 1.85, 9.2, 1.85, pillarMat, true);
  addBox("North Portal West Cap", -7.2, y0 + 9.45, -12.6, 2.2, 0.5, 2.2, beamMat, true);
  addBox("North Portal East Pylon", 7.2, y0 + 4.6, -12.6, 1.85, 9.2, 1.85, pillarMat, true);
  addBox("North Portal East Cap", 7.2, y0 + 9.45, -12.6, 2.2, 0.5, 2.2, beamMat, true);

  // Architectural Tinted Glass Balustrades across the wide north overlook (tests NativeTransparency OIT + Froxel + Analytic Fog!)
  addBox("Glass Balustrade Center", 0, y0 + 0.72, -13.4, 11.4, 1.15, 0.08, glassMat, false);
  addBox("Glass Rail Center", 0, y0 + 1.32, -13.4, 11.8, 0.08, 0.14, bronzeMat, true);
  for (const gx of [-5.8, -2.0, 2.0, 5.8]) {
    addBox(`Glass Post x=${gx}`, gx, y0 + 0.68, -13.4, 0.14, 1.36, 0.14, bronzeMat, true);
  }

  // 4 Bronze-Brazier Lantern Pedestals + Warm Amber PointLights (for dusk/night local Froxel fog glow!)
  const lanternPositions: readonly Vec3[] = [
    [-7.8, y0, -8.8],
    [7.8, y0, -8.8],
    [-7.8, y0, 4.2],
    [7.8, y0, 4.2]
  ];
  const lanterns: PointLight[] = [];
  for (let i = 0; i < lanternPositions.length; i++) {
    const [lx, ly, lz] = lanternPositions[i]!;
    addBox(`Brazier Plinth ${i}`, lx, ly + 0.75, lz, 0.95, 1.5, 0.95, stepMat, true);
    addBox(`Brazier Bowl ${i}`, lx, ly + 1.65, lz, 1.15, 0.32, 1.15, bronzeMat, true);
    addBox(`Brazier Coals ${i}`, lx, ly + 1.85, lz, 0.72, 0.22, 0.72, emberMat, false);

    const pt = new PointLight();
    pt.position.set(lx, ly + 2.35, lz);
    pt.color.set(1.0, 0.56, 0.2);
    pt.intensity = 120;
    pt.distance = 28;
    pt.casts_shadow = false;
    scene.add(pt);
    lanterns.push(pt);
  }

  // Atmospheric Depth Monoliths descending into the gorge (at z = -58, -115, -185, -265 m -> visual ruler toward 300 m seam!)
  const monolithCoords: readonly (readonly [number, number, number])[] = [
    [-22, -58, 11.0],
    [26, -115, 14.5],
    [-34, -185, 18.0],
    [32, -265, 22.0]
  ];
  for (let i = 0; i < monolithCoords.length; i++) {
    const [mx, mz, mh] = monolithCoords[i]!;
    const my = sanctuaryTerrainHeight(mx, mz);
    addBox(`Gorge Monolith ${i}`, mx, my + mh * 0.45, mz, 2.4, mh, 2.4, pillarMat, true);
  }

  // 2 Wind-drifted local valley ParticipatingMediaVolumes inside the gorge (< 300 m Froxel range)
  const gorgeMistNear: ParticipatingMediaVolume = {
    transform: { matrix: makeMatrix(-15, 58, -115, 210, 56, 120) },
    particle_spec: {
      scattering: [0.0055, 0.0062, 0.0072],
      extinction: [0.0065, 0.0072, 0.0082],
      g: 0.68,
      radius: 0.0
    },
    fade_distance: 0.22,
    density: 0.85
  };
  const gorgeMistMid: ParticipatingMediaVolume = {
    transform: { matrix: makeMatrix(24, 52, -230, 280, 68, 150) },
    particle_spec: {
      scattering: [0.0045, 0.0052, 0.0062],
      extinction: [0.0054, 0.0061, 0.0071],
      g: 0.68,
      radius: 0.0
    },
    fade_distance: 0.24,
    density: 0.75
  };

  scene.updateMatrices();

  const state: ShowcaseRuntimeState = {
    sunAzimuthDeg: 171,
    sunElevationDeg: 9.5,
    sunStrength: 1.0,
    hazeScale: 1.15,
    ozoneScale: 1.0,
    rayleighScale: 1.0,
    moonAzimuthDeg: 195,
    moonElevationDeg: 26,
    moonIntensity: 0.0,
    starIntensity: 0.0,
    skyLuminanceScale: 1.0,
    exposure: 1.0,
    bloom: true,
    fogEnabled: true,
    froxelEnabled: true,
    froxelQuality: "balanced",
    visibilityKm: 3.4,
    baseHeight: 112,
    heightFalloff: 0.018,
    secondDensity: 3.2,
    secondBaseHeight: 42,
    secondHeightFalloff: 0.045,
    phaseG: 0.72,
    noiseStrength: 0.38,
    noiseScale: 0.022,
    temporalBlend: 0.9,
    fogShadows: true,
    fogLocalLights: true,
    localVolumesEnabled: true,
    skyContribution: 1.0,
    lightShaftsEnabled: true,
    lightShaftsIntensity: 0.55,
    lightShaftsDecay: 0.95,
    lightShaftsDensity: 0.85,
    windDirectionDeg: 28,
    windSpeed: 8.0,
    windGust: 0.35,
    lanternIntensity: 90
  };

  let volumesAttached = false;

  function applyAll(): void {
    const env = scene.physical_environment;
    env.setSource("physical");
    env.setSolarEnabled(true);
    env.setSkyLuminanceScale(state.skyLuminanceScale);
    env.aerialPerspectiveEnabled = true;
    env.weather.configure({ enabled: false });

    const sAz = (state.sunAzimuthDeg * Math.PI) / 180;
    const sEl = (state.sunElevationDeg * Math.PI) / 180;
    env.setSun(
      [Math.sin(sAz) * Math.cos(sEl), Math.sin(sEl), Math.cos(sAz) * Math.cos(sEl)],
      [1.474 * state.sunStrength, 1.8504 * state.sunStrength, 1.91198 * state.sunStrength]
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
      groundAlbedo: [0.12, 0.12, 0.11]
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
      gustFrequencyHz: 0.16
    });

    // Koschmieder visibility -> extinction beta = 3.912 / V(m)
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
      maxDistance: 22000,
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
      if (wantVolumes) {
        scene.volumetrics.add(gorgeMistNear);
        scene.volumetrics.add(gorgeMistMid);
      } else {
        scene.volumetrics.remove(gorgeMistNear);
        scene.volumetrics.remove(gorgeMistMid);
      }
      volumesAttached = wantVolumes;
    }

    const emissiveGain = Math.min(0.65, Math.max(0.04, state.lanternIntensity * 0.028));
    emberMat.emissive_factor.set(emissiveGain * 1.0, emissiveGain * 0.36, emissiveGain * 0.06, 1);
    for (const pt of lanterns) {
      pt.intensity = state.lanternIntensity;
    }
  }

  function updateDynamic(timeSeconds: number): void {
    scene.physical_environment.setTimeSeconds(timeSeconds);
    // Gentle organic flicker on the 4 sanctuary fire braziers
    if (state.lanternIntensity > 1) {
      for (let i = 0; i < lanterns.length; i++) {
        const flicker = 0.92 + 0.08 * Math.sin(timeSeconds * (5.3 + i * 1.7) + i * 2.1);
        lanterns[i]!.intensity = state.lanternIntensity * flicker;
      }
    }
  }

  applyAll();
  return { scene, state, terrainHeight: sanctuaryTerrainHeight, applyAll, updateDynamic };
}

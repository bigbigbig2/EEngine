import {
  BoxGeometry,
  Mesh,
  PointLight,
  Scene,
  StandardMaterial,
  type ParticipatingMediaVolume
} from "../../../engine/src/index.ts";
import {
  LAKE_ELEVATION,
  LOOKOUT_ELEVATION,
  buildErodedAlpineTerrain
} from "./terrain.ts";
import { createShowcaseTextures, type MaterialTextureSet } from "./textures.ts";

export type Vec3 = readonly [number, number, number];

export interface ShowcaseWorld {
  readonly scene: Scene;
  readonly syncLocalEffects: (localMistEnabled: boolean) => void;
}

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

  // Cliff plinth sits cleanly beneath deck at Y - 0.25 to avoid coplanar z-fighting
  addBox(scene, unitBox, stoneMat, "Cliff Plinth", 0, Y - 6.25, 0, 26, 12.0, 22, true);
  addBox(scene, unitBox, basaltMat, "Main Terrace Deck", 0, Y - 0.25, 0, 24, 0.5, 20, true);

  // Shallow infinity reflecting pool on the forward edge
  addBox(scene, unitBox, poolMat, "Reflecting Pool", -1.5, Y + 0.02, -6.2, 15.0, 0.08, 5.2, false);
  addBox(scene, unitBox, basaltMat, "Pool Coping Front", -1.5, Y + 0.12, -9.0, 15.6, 0.24, 0.45, false);

  // Minimalist Eastern Colonnade (6 tall stone monolith pillars + louvered canopy for crisp VSM Froxel God Rays)
  const colX = 8.4;
  const colH = 5.4;
  for (let i = 0; i < 6; i++) {
    const pz = 7.2 - i * 3.0;
    addBox(scene, unitBox, stoneMat, `Colonnade Pillar ${i}`, colX, Y + colH * 0.5, pz, 0.52, colH, 0.52, true);
  }
  addBox(scene, unitBox, stoneMat, "Colonnade Beam Outer", colX, Y + colH + 0.22, -0.3, 0.68, 0.44, 16.4, true);
  addBox(scene, unitBox, stoneMat, "Colonnade Beam Inner", colX - 4.2, Y + colH + 0.22, -0.3, 0.52, 0.44, 16.4, true);
  for (let i = 0; i < 12; i++) {
    const lz = 7.0 - i * 1.32;
    addBox(scene, unitBox, bronzeMat, `Canopy Louver ${i}`, colX - 2.1, Y + colH + 0.32, lz, 4.4, 0.14, 0.16, true);
  }
  addBox(scene, unitBox, stoneMat, "West Parapet", -11.4, Y + 0.45, 0.5, 0.45, 0.9, 17.0, true);

  // 4. Two Warm Recessed Architectural Stone Lanterns (automatically respond to Scene.weather twilight/night)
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

  // Activate W4 Scene.weather state machine (aligned with southern ocean vista + eastern colonnade sunset)
  scene.weather.setAstronomy({
    latitudeDeg: 35.0,
    dayOfYear: 305,
    northAzimuthDeg: 196.0,
    moonOrbitalOffsetHours: 12.2,
    moonPhase: 0.82,
    override: null
  });
  scene.weather.setPreset("goldenDusk", { syncTimeOfDay: true });

  function syncLocalEffects(localMistEnabled: boolean): void {
    const snap = scene.weather.snapshot();
    const wantVolumes = localMistEnabled && snap.controls.fogEnabled && snap.controls.froxelEnabled;
    if (wantVolumes !== volumesAttached) {
      if (wantVolumes) {
        scene.volumetrics.add(coastalMist);
      } else {
        scene.volumetrics.remove(coastalMist);
      }
      volumesAttached = wantVolumes;
    }

    // Automatically warm up architectural lanterns as twilight falls into night
    const twilight = 1.0 - snap.astronomy.daylightFactor;
    const lanternPower = twilight < 0.05 ? 0.0 : 2.5 + twilight * 11.5;
    for (const pt of lanterns) {
      pt.intensity = lanternPower;
    }
    scene.weather.setOverrides({
      fog: { localLighting: lanternPower > 0.1 }
    });
  }

  syncLocalEffects(true);
  return { scene, syncLocalEffects };
}

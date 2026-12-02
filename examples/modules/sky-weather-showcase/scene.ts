import {
  BoxGeometry,
  Mesh,
  PointLight,
  Scene,
  StandardMaterial,
  type Geometry,
  type ParticipatingMediaVolume
} from "../../../engine/src/index.ts";
import {
  createGroundGridPreviewTexture,
  GROUND_HALF_EXTENT,
  GROUND_SCENE_DEFAULTS,
  type GroundGridSpacingMeters
} from "../../shared/mesa-scene.ts";
import { geometry, sphere } from "../../shared/showcase-geometry.ts";

export type Vec3 = readonly [number, number, number];

export interface ShowcaseWorld {
  readonly scene: Scene;
  /** Updates local pavilion volumetric mist volume & twilight lanterns; returns whether lanterns are active. */
  readonly syncLocalEffects: (localMistEnabled: boolean, localMistDensity: number) => boolean;
  readonly setGroundGridSpacing: (spacingMeters: GroundGridSpacingMeters) => void;
  readonly getGroundGridSpacing: () => GroundGridSpacingMeters;
}

const GROUND_SIZE = GROUND_HALF_EXTENT * 2;
const GROUND_GRID_TILE_CELLS = 10;

function srgbToLinear(v: number): number {
  const n = v / 255;
  return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
}

function setHexColor(mat: StandardMaterial, hex: string): void {
  const clean = hex.replace("#", "");
  const n = Number.parseInt(clean, 16);
  mat.diffuse_color.set(
    srgbToLinear((n >>> 16) & 0xff),
    srgbToLinear((n >>> 8) & 0xff),
    srgbToLinear(n & 0xff),
    1.0
  );
}

function makeSolidMaterial(name: string, rgb: Vec3, roughness: number, metallic: number): StandardMaterial {
  const mat = new StandardMaterial();
  mat.name = name;
  mat.diffuse_color.set(rgb[0], rgb[1], rgb[2], 1.0);
  mat.roughness_factor = roughness;
  mat.metallic_factor = metallic;
  return mat;
}

function createCylinderGeometry(name: string, radius: number, height: number, segments = 32): Geometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const halfH = height * 0.5;

  for (let i = 0; i <= segments; i++) {
    const u = i / segments;
    const theta = u * Math.PI * 2;
    const cx = Math.cos(theta);
    const sz = Math.sin(theta);
    positions.push(cx * radius, -halfH, sz * radius);
    normals.push(cx, 0, sz);
    uvs.push(u, 0);

    positions.push(cx * radius, halfH, sz * radius);
    normals.push(cx, 0, sz);
    uvs.push(u, 1);
  }
  for (let i = 0; i < segments; i++) {
    const b0 = i * 2;
    const t0 = b0 + 1;
    const b1 = b0 + 2;
    const t1 = b0 + 3;
    indices.push(b0, b1, t0, b1, t1, t0);
  }

  const topCenter = positions.length / 3;
  positions.push(0, halfH, 0);
  normals.push(0, 1, 0);
  uvs.push(0.5, 0.5);
  for (let i = 0; i <= segments; i++) {
    const theta = (i / segments) * Math.PI * 2;
    const cx = Math.cos(theta);
    const sz = Math.sin(theta);
    positions.push(cx * radius, halfH, sz * radius);
    normals.push(0, 1, 0);
    uvs.push(0.5 + cx * 0.5, 0.5 + sz * 0.5);
  }
  for (let i = 0; i < segments; i++) {
    indices.push(topCenter, topCenter + 1 + i + 1, topCenter + 1 + i);
  }

  const botCenter = positions.length / 3;
  positions.push(0, -halfH, 0);
  normals.push(0, -1, 0);
  uvs.push(0.5, 0.5);
  for (let i = 0; i <= segments; i++) {
    const theta = (i / segments) * Math.PI * 2;
    const cx = Math.cos(theta);
    const sz = Math.sin(theta);
    positions.push(cx * radius, -halfH, sz * radius);
    normals.push(0, -1, 0);
    uvs.push(0.5 + cx * 0.5, 0.5 + sz * 0.5);
  }
  for (let i = 0; i < segments; i++) {
    indices.push(botCenter, botCenter + 1 + i, botCenter + 1 + i + 1);
  }

  return geometry(name, positions, normals, uvs, indices);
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
  yawDeg = 0,
  castShadow = true
): Mesh {
  const mesh = Mesh.from(unitBox, mat);
  mesh.name = name;
  mesh.position.set(cx, cy, cz);
  mesh.localTransform.scale.set(sx, sy, sz);
  if (Math.abs(yawDeg) > 1e-4) {
    const half = (yawDeg * Math.PI) / 360;
    mesh.quaternion.set(0, Math.sin(half), 0, Math.cos(half));
  }
  mesh.castShadow = castShadow;
  mesh.receiveShadow = true;
  mesh.updateMatrices();
  scene.add(mesh);
  return mesh;
}

function addSphere(
  scene: Scene,
  unitSphere: Geometry,
  mat: StandardMaterial,
  name: string,
  cx: number,
  cy: number,
  cz: number,
  radius: number
): Mesh {
  const mesh = Mesh.from(unitSphere, mat);
  mesh.name = name;
  mesh.position.set(cx, cy, cz);
  mesh.localTransform.scale.set(radius, radius, radius);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.updateMatrices();
  scene.add(mesh);
  return mesh;
}

export function createWeatherShowcaseWorld(): ShowcaseWorld {
  const scene = new Scene();
  const unitBox = new BoxGeometry(1, 1, 1);
  const unitSphere = sphere();
  const columnGeom = createCylinderGeometry("Pavilion Column", 0.24, 4.4, 28);

  // 1. Vast 30 km x 30 km Mesa Procedural Grid Ground
  let gridSpacing: GroundGridSpacingMeters = 1;
  const groundMaterial = new StandardMaterial();
  groundMaterial.name = "Mesa Procedural Grid Ground";
  setHexColor(groundMaterial, GROUND_SCENE_DEFAULTS.baseColor);
  groundMaterial.roughness_factor = GROUND_SCENE_DEFAULTS.roughness;
  groundMaterial.metallic_factor = GROUND_SCENE_DEFAULTS.metallic;
  groundMaterial.texture_albedo = createGroundGridPreviewTexture(GROUND_SCENE_DEFAULTS);

  const setGroundGridSpacing = (spacingMeters: GroundGridSpacingMeters): void => {
    gridSpacing = spacingMeters;
    const uvScale = GROUND_SIZE / (spacingMeters * GROUND_GRID_TILE_CELLS);
    groundMaterial.base_color_uv_scale = [uvScale, uvScale];
  };
  setGroundGridSpacing(1);

  const extent = GROUND_HALF_EXTENT;
  const ground = Mesh.from(
    geometry(
      "Mesa Weather Grid Ground",
      [-extent, 0, -extent, extent, 0, -extent, extent, 0, extent, -extent, 0, extent],
      [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
      [0, 0, 1, 0, 1, 1, 0, 1],
      [0, 2, 1, 0, 3, 2]
    ),
    groundMaterial
  );
  ground.name = "Mesa Weather Grid Ground";
  ground.castShadow = false;
  ground.receiveShadow = true;
  ground.updateMatrices();
  scene.add(ground);

  // 2. Center Minimalist Architectural & PBR Geometric Plaza (compact +-10 m footprint on y = 0)
  const concreteMat = makeSolidMaterial("Architectural Concrete", [0.56, 0.56, 0.54], 0.84, 0.0);
  const limestoneMat = makeSolidMaterial("Warm Limestone", [0.72, 0.69, 0.64], 0.82, 0.0);
  const alabasterMat = makeSolidMaterial("Matte Alabaster", [0.82, 0.81, 0.78], 0.88, 0.0);
  const darkBronzeMat = makeSolidMaterial("Anodized Dark Bronze", [0.09, 0.09, 0.10], 0.34, 0.86);
  const chromeMat = makeSolidMaterial("Mirror Chrome", [0.92, 0.94, 0.97], 0.05, 1.0);
  const obsidianMat = makeSolidMaterial("Satin Obsidian", [0.07, 0.08, 0.10], 0.20, 0.0);
  const brassMat = makeSolidMaterial("Brushed Brass", [0.84, 0.68, 0.34], 0.26, 0.94);
  const terracottaMat = makeSolidMaterial("Matte Terracotta", [0.58, 0.25, 0.16], 0.78, 0.0);

  // Low architectural plinth (top at y = 0.26 m)
  addBox(scene, unitBox, darkBronzeMat, "Plinth Perimeter Trim", 0, 0.06, 0, 13.6, 0.12, 13.6, 0, true);
  addBox(scene, unitBox, concreteMat, "Main Plinth Deck", 0, 0.13, 0, 13.2, 0.26, 13.2, 0, true);

  // East cantilevered architectural pavilion & louvered overhang (crisp VSM volumetric god rays + future shelter)
  const deckY = 0.26;
  const colZ = [-4.8, -1.6, 1.6, 4.8];
  for (let i = 0; i < colZ.length; i++) {
    const col = Mesh.from(columnGeom, limestoneMat);
    col.name = `Pavilion Column ${i}`;
    col.position.set(5.4, deckY + 2.2, colZ[i]!);
    col.castShadow = true;
    col.receiveShadow = true;
    col.updateMatrices();
    scene.add(col);
  }
  addBox(scene, unitBox, limestoneMat, "Inner Pier North", 2.2, deckY + 2.2, -4.8, 0.42, 4.4, 0.42);
  addBox(scene, unitBox, limestoneMat, "Inner Pier South", 2.2, deckY + 2.2, 4.8, 0.42, 4.4, 0.42);
  addBox(scene, unitBox, concreteMat, "Pavilion Roof Slab", 3.85, deckY + 4.54, 0.0, 4.6, 0.28, 11.4);
  addBox(scene, unitBox, darkBronzeMat, "Pavilion Fascia Outer", 1.52, deckY + 4.54, 0.0, 0.12, 0.30, 11.4);
  for (let i = 0; i < 9; i++) {
    const lz = -4.8 + i * 1.2;
    addBox(scene, unitBox, darkBronzeMat, `Canopy Louver ${i}`, 0.75, deckY + 4.54, lz, 1.5, 0.10, 0.14);
  }

  // Hero PBR calibration spheres on clean pedestals
  addBox(scene, unitBox, obsidianMat, "Chrome Pedestal", -1.6, deckY + 0.25, 0.4, 1.4, 0.50, 1.4);
  addSphere(scene, unitSphere, chromeMat, "Mirror Chrome Sphere", -1.6, deckY + 0.50 + 1.05, 0.4, 1.05);

  addBox(scene, unitBox, concreteMat, "Alabaster Pedestal", -2.2, deckY + 0.175, -3.5, 1.15, 0.35, 1.15);
  addSphere(scene, unitSphere, alabasterMat, "Matte Alabaster Sphere", -2.2, deckY + 0.35 + 0.85, -3.5, 0.85);

  addBox(scene, unitBox, concreteMat, "Obsidian Pedestal", -4.8, deckY + 0.175, -0.8, 1.05, 0.35, 1.05);
  addSphere(scene, unitSphere, obsidianMat, "Satin Obsidian Sphere", -4.8, deckY + 0.35 + 0.78, -0.8, 0.78);

  // Sculptural monoliths, brushed brass slab, terracotta cube & stepped grid blocks
  addBox(scene, unitBox, limestoneMat, "Tall Architectural Monolith", -5.2, deckY + 2.6, -4.6, 1.2, 5.2, 1.2);
  addBox(scene, unitBox, brassMat, "Brushed Brass Slab", 0.35, deckY + 1.4, -3.6, 0.38, 2.8, 1.45);
  addBox(scene, unitBox, terracottaMat, "Terracotta Calibration Cube", -1.2, deckY + 0.675, 3.8, 1.35, 1.35, 1.35, 28);
  addBox(scene, unitBox, concreteMat, "Grid Marker Block Tall", -9.5, 0.90, -2.0, 1.2, 1.8, 1.2);
  addBox(scene, unitBox, limestoneMat, "Grid Marker Block Mid", -9.5, 0.55, 0.4, 1.1, 1.1, 1.1, 15);
  addBox(scene, unitBox, darkBronzeMat, "Grid Marker Block Low", -9.5, 0.325, 2.5, 0.95, 0.65, 0.95);

  // 3. Two Recessed Warm Architectural Bollard Lanterns (ONLY active in twilight/night: sunElevationDeg < 1.5 deg)
  const lanterns: PointLight[] = [];
  const lanternCoords: readonly Vec3[] = [
    [3.3, deckY + 0.85, 3.1],
    [3.3, deckY + 0.85, -3.1]
  ];
  for (let i = 0; i < lanternCoords.length; i++) {
    const [lx, ly, lz] = lanternCoords[i]!;
    addBox(scene, unitBox, darkBronzeMat, `Lantern Bollard ${i}`, lx, deckY + 0.35, lz, 0.26, 0.70, 0.26);
    const pt = new PointLight();
    pt.position.set(lx, ly + 0.2, lz);
    pt.color.set(1.0, 0.64, 0.30);
    pt.intensity = 0.0;
    pt.distance = 24.0;
    pt.updateMatrices();
    scene.add(pt);
    lanterns.push(pt);
  }

  // Real local ParticipatingMediaVolume enveloping the pavilion & plaza (0, 4.5, 0)
  // so morning/dusk low-angle sunlight carves unmistakably crisp 3D VSM Froxel volumetric god rays!
  const pavilionMist: ParticipatingMediaVolume = {
    transform: {
      matrix: new Float32Array([
        34, 0, 0, 0,
        0, 10, 0, 0,
        0, 0, 34, 0,
        0, 4.5, 0, 1
      ])
    },
    particle_spec: {
      scattering: [0.016, 0.0165, 0.0175],
      extinction: [0.017, 0.0172, 0.018],
      // radius == 0 selects oriented box [-0.5, 0.5]^3 scaled by transform (34 x 10 x 34 m).
      radius: 0,
      g: 0.8
    },
    fade_distance: 0.2,
    density: 1.0
  };
  let volumesAttached = false;

  // 4. Activate W4 Scene.weather
  scene.weather.setAstronomy({
    latitudeDeg: 35.0,
    dayOfYear: 305,
    northAzimuthDeg: 154.0,
    moonOrbitalOffsetHours: 12.2,
    moonPhase: 0.82,
    override: null
  });
  scene.weather.setPreset("partlyCloudy", { syncTimeOfDay: false });
  scene.weather.setTimeOfDay(9.05);

  function syncLocalEffects(localMistEnabled: boolean, localMistDensity: number): boolean {
    const snap = scene.weather.snapshot();
    const clampedDensity = Math.max(0, Math.min(3.0, localMistDensity));
    const wantVolumes =
      localMistEnabled && clampedDensity > 1e-4 && snap.controls.fogEnabled && snap.controls.froxelEnabled;
    pavilionMist.density = clampedDensity;
    if (wantVolumes !== volumesAttached) {
      if (wantVolumes) {
        scene.volumetrics.add(pavilionMist);
      } else {
        scene.volumetrics.remove(pavilionMist);
      }
      volumesAttached = wantVolumes;
    }

    // Only activate architectural lanterns in genuine dusk/twilight/night (sun < +1.5 deg),
    // never blasting artificial floodlights during bright morning sunrise!
    const el = snap.astronomy.sunElevationDeg;
    const nightWeight = el >= 1.5 ? 0.0 : el <= -6.0 ? 1.0 : (1.5 - el) / 7.5;
    const lanternPower = nightWeight <= 1e-3 ? 0.0 : 1.5 + nightWeight * 5.0;
    for (const pt of lanterns) {
      pt.intensity = lanternPower;
    }
    return lanternPower > 0.1;
  }

  syncLocalEffects(false, 0.75);
  return {
    scene,
    syncLocalEffects,
    setGroundGridSpacing,
    getGroundGridSpacing: () => gridSpacing
  };
}

import { Attribute } from "../../../engine/src/geometry/Attribute.ts";
import { Geometry } from "../../../engine/src/geometry/Geometry.ts";
import { GeometryAttribute } from "../../../engine/src/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "../../../engine/src/geometry/GeometryBuilder.ts";
import {
  BoxGeometry,
  DrawSide,
  Mesh,
  PointLight,
  Scene,
  StandardMaterial,
  type ParticipatingMediaVolume
} from "../../../engine/src/index.ts";
import type { CloudQuality } from "../../../engine/src/index.ts";
import type { FroxelFogQuality } from "../../../engine/src/scene/Scene.ts";
import {
  LAKE_ELEVATION,
  LOOKOUT_ELEVATION,
  buildErodedAlpineTerrain
} from "./terrain.ts";
import { createShowcaseTextures, type MaterialTextureSet } from "./textures.ts";

export type Vec3 = readonly [number, number, number];

export interface ShowcaseRuntimeState {
  // W1 Physical Atmosphere & Celestials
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
  // W2 Unified Fog + Wind + LightShafts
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
  // W2 GlobalWindField
  windDirectionDeg: number;
  windSpeed: number;
  windGust: number;
  // W3 Volumetric Clouds + 2D Cirrus
  cloudsEnabled: boolean;
  cloudQuality: CloudQuality;
  cloudCoverage: number;
  cloudType: number;
  cirrusCoverage: number;
  cloudBaseAltitude: number;
  cloudThickness: number;
  cloudDensityScale: number;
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
  tex: MaterialTextureSet,
  tint: Vec3,
  uvScale: readonly [number, number],
  roughness: number,
  metallic: number
): StandardMaterial {
  const mat = new StandardMaterial();
  mat.name = name;
  mat.diffuse_color.set(tint[0], tint[1], tint[2], 1);
  mat.roughness_factor = roughness;
  mat.metallic_factor = metallic;
  mat.texture_albedo = tex.albedo;
  mat.texture_normal = tex.normal;
  mat.texture_orm = tex.orm;
  mat.base_color_uv_scale = [uvScale[0], uvScale[1]];
  mat.normal_uv_scale = [uvScale[0], uvScale[1]];
  mat.orm_uv_scale = [uvScale[0], uvScale[1]];
  return mat;
}

function makeSolidMaterial(name: string, rgb: Vec3, roughness: number, metallic: number): StandardMaterial {
  const mat = new StandardMaterial();
  mat.name = name;
  mat.diffuse_color.set(rgb[0], rgb[1], rgb[2], 1);
  mat.roughness_factor = roughness;
  mat.metallic_factor = metallic;
  return mat;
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

/** Deterministic PRNG for organic boulder & pine placement. */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Builds a natural faceted alpine granite boulder Geometry via angular displaced sphere. */
function buildBoulderGeometry(seed: number): Geometry {
  const latSteps = 12;
  const lonSteps = 16;
  const verts = (latSteps + 1) * (lonSteps + 1);
  const positions = new Float32Array(verts * 3);
  const normals = new Float32Array(verts * 3);
  const uvs = new Float32Array(verts * 2);
  const indices: number[] = [];

  const rng = makeRng(seed);
  // 5 random fracture planes to carve realistic angular granite rock faces
  const planes: Array<[number, number, number, number]> = [];
  for (let i = 0; i < 6; i++) {
    const th = rng() * Math.PI * 2;
    const ph = Math.acos(2 * rng() - 1);
    planes.push([
      Math.sin(ph) * Math.cos(th),
      Math.cos(ph),
      Math.sin(ph) * Math.sin(th),
      0.72 + rng() * 0.28
    ]);
  }

  for (let iy = 0; iy <= latSteps; iy++) {
    const v = iy / latSteps;
    const phi = v * Math.PI;
    for (let ix = 0; ix <= lonSteps; ix++) {
      const u = ix / lonSteps;
      const theta = u * Math.PI * 2;
      let nx = Math.sin(phi) * Math.cos(theta);
      let ny = Math.cos(phi);
      let nz = Math.sin(phi) * Math.sin(theta);

      let r = 1.0 + 0.16 * Math.sin(nx * 4.1 + seed) * Math.cos(nz * 3.7 - ny * 2.5);
      for (const [px, py, pz, cut] of planes) {
        const d = nx * px + ny * py + nz * pz;
        if (d > 0.25) {
          r = Math.min(r, cut / d);
        }
      }
      // Slightly flatten bottom so boulders sit naturally in the ground
      if (ny < -0.25) {
        r *= 0.85;
      }

      const at = iy * (lonSteps + 1) + ix;
      positions[at * 3 + 0] = nx * r;
      positions[at * 3 + 1] = ny * r * 0.72;
      positions[at * 3 + 2] = nz * r;
      uvs[at * 2 + 0] = u * 2;
      uvs[at * 2 + 1] = v * 2;
    }
  }

  for (let iy = 0; iy < latSteps; iy++) {
    for (let ix = 0; ix < lonSteps; ix++) {
      const a = iy * (lonSteps + 1) + ix;
      const b = a + lonSteps + 1;
      indices.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }

  // Recompute smooth-faceted vertex normals from triangle cross products
  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i]! * 3;
    const i1 = indices[i + 1]! * 3;
    const i2 = indices[i + 2]! * 3;
    const ax = positions[i1]! - positions[i0]!;
    const ay = positions[i1 + 1]! - positions[i0 + 1]!;
    const az = positions[i1 + 2]! - positions[i0 + 2]!;
    const bx = positions[i2]! - positions[i0]!;
    const by = positions[i2 + 1]! - positions[i0 + 1]!;
    const bz = positions[i2 + 2]! - positions[i0 + 2]!;
    const cx = ay * bz - az * by;
    const cy = az * bx - ax * bz;
    const cz = ax * by - ay * bx;
    for (const k of [i0, i1, i2]) {
      normals[k] = normals[k]! + cx;
      normals[k + 1] = normals[k + 1]! + cy;
      normals[k + 2] = normals[k + 2]! + cz;
    }
  }
  for (let i = 0; i < verts; i++) {
    const k = i * 3;
    const l = Math.hypot(normals[k]!, normals[k + 1]!, normals[k + 2]!) || 1;
    normals[k] = normals[k]! / l;
    normals[k + 1] = normals[k + 1]! / l;
    normals[k + 2] = normals[k + 2]! / l;
  }

  const builder = new GeometryBuilder();
  builder.name = `Alpine Boulder ${seed}`;
  builder.index = Attribute.from(new Uint32Array(indices), 1, "index");
  builder.addAttribute(Attribute.from(positions, 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(normals, 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(uvs, 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `alpine-boulder-${seed}` }));
}

/**
 * Builds a multi-tier alpine spruce / fir conifer canopy Geometry (7 irregular star-scalloped
 * bough tiers for crisp realistic evergreen silhouettes & VSM volumetric God-Ray slicing!).
 */
function buildConiferCanopyGeometry(): Geometry {
  const posList: number[] = [];
  const normList: number[] = [];
  const uvList: number[] = [];
  const idxList: number[] = [];
  const rng = makeRng(91042);

  const pushTri = (a: Vec3, b: Vec3, c: Vec3): void => {
    const base = posList.length / 3;
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    for (const p of [a, b, c]) {
      posList.push(p[0], p[1], p[2]);
      normList.push(nx, ny, nz);
      uvList.push(p[0] * 0.3 + 0.5, p[1] * 0.2);
    }
    idxList.push(base, base + 1, base + 2);
  };

  const tiers = 11;
  const segs = 14;
  for (let t = 0; t < tiers; t++) {
    const f = t / (tiers - 1); // 0 = bottom, 1 = crown
    const yBase = 1.5 + f * 7.2 + (rng() - 0.5) * 0.25;
    const yTip = yBase + 1.9 - f * 0.7;
    const radius = (2.35 * Math.pow(1 - f * 0.78, 0.9) + 0.24) * (0.86 + rng() * 0.3);
    const rot = t * 1.17 + rng() * 0.4;
    const leanX = (rng() - 0.5) * 0.24 * (1 - f * 0.5);
    const leanZ = (rng() - 0.5) * 0.24 * (1 - f * 0.5);
    const tip: Vec3 = [leanX, yTip, leanZ];
    const ring: Vec3[] = [];
    for (let s = 0; s < segs; s++) {
      const ang = rot + (s / segs) * Math.PI * 2 + (rng() - 0.5) * 0.18;
      // Organic irregular subalpine spruce bough clusters (asymmetric lengths & vertical droop)
      const cluster = s % 2 === 0 ? 0.88 + rng() * 0.38 : 0.48 + rng() * 0.22;
      const r = radius * cluster;
      const droop = s % 2 === 0 ? -0.42 * (1 - f * 0.6) - rng() * 0.22 : 0.05 + rng() * 0.12;
      ring.push([leanX + Math.cos(ang) * r, yBase + droop, leanZ + Math.sin(ang) * r]);
    }
    const centerLow: Vec3 = [leanX, yBase + 0.18, leanZ];
    for (let s = 0; s < segs; s++) {
      const p0 = ring[s]!;
      const p1 = ring[(s + 1) % segs]!;
      pushTri(tip, p1, p0);
      pushTri(centerLow, p0, p1);
    }
  }

  const builder = new GeometryBuilder();
  builder.name = "Alpine Spruce Canopy";
  builder.index = Attribute.from(new Uint32Array(idxList), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(posList), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(normList), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uvList), 2, GeometryAttribute.Uv0));
  return new Geometry(builder.toSourceGeometry({ sourceId: "alpine-spruce-canopy" }));
}

/** Builds a tapered cylindrical trunk/post Geometry. */
function buildCylinderGeometry(rBottom: number, rTop: number, height: number, segs = 10): Geometry {
  const posList: number[] = [];
  const normList: number[] = [];
  const uvList: number[] = [];
  const idxList: number[] = [];
  for (let i = 0; i <= segs; i++) {
    const u = i / segs;
    const ang = u * Math.PI * 2;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    posList.push(ca * rBottom, 0, sa * rBottom);
    normList.push(ca, 0, sa);
    uvList.push(u, 0);
    posList.push(ca * rTop, height, sa * rTop);
    normList.push(ca, 0, sa);
    uvList.push(u, 1);
  }
  for (let i = 0; i < segs; i++) {
    const a = i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    idxList.push(a, c, b, b, c, d);
  }
  const builder = new GeometryBuilder();
  builder.name = "Alpine Spruce Trunk";
  builder.index = Attribute.from(new Uint32Array(idxList), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(posList), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(normList), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uvList), 2, GeometryAttribute.Uv0));
  return new Geometry(builder.toSourceGeometry({ sourceId: "alpine-spruce-trunk" }));
}

const BASE_RAYLEIGH: Vec3 = [0.005802, 0.013558, 0.0331];
const BASE_MIE_SCAT: Vec3 = [0.003996, 0.003996, 0.003996];
const BASE_MIE_EXT: Vec3 = [0.00444, 0.00444, 0.00444];
const BASE_OZONE: Vec3 = [0.00065, 0.001881, 0.000085];

// Balanced solar chromatic irradiance matching EEngine physical sky calibration (mesa-scene.ts).
const BALANCED_SUN_IRRADIANCE: Vec3 = [1.04, 1.48, 1.6];

export function createHighlandSanctuaryWorld(): ShowcaseWorld {
  const scene = new Scene();
  const tex = createShowcaseTextures();

  // 1. Hydraulically-eroded 320x320 Alpine Massif + 1024x1024 world-space macro PBR maps
  const terrain = buildErodedAlpineTerrain();
  const terrainMat = new StandardMaterial();
  terrainMat.name = "Alpine Eroded Terrain";
  terrainMat.diffuse_color.set(1, 1, 1, 1);
  terrainMat.roughness_factor = 1.0;
  terrainMat.metallic_factor = 0.0;
  terrainMat.texture_albedo = terrain.albedoMap;
  terrainMat.texture_normal = terrain.normalMap;
  terrainMat.texture_orm = terrain.ormMap;
  const terrainMesh = Mesh.from(terrain.geometry, terrainMat);
  terrainMesh.name = "Alpine Terrain";
  terrainMesh.castShadow = true;
  terrainMesh.receiveShadow = true;
  terrainMesh.updateMatrices();
  scene.add(terrainMesh);

  // 2. Mirror-Calm Glacial Alpine Lake filling the deep valley floor (y = 24 m)
  const lakeMat = makeSolidMaterial("Glacial Alpine Lake", [0.014, 0.032, 0.048], 0.055, 0.04);
  const lakePlane = Mesh.from(new BoxGeometry(1, 1, 1), lakeMat);
  lakePlane.name = "Glacial Lake";
  lakePlane.position.set(0, LAKE_ELEVATION - 0.5, -1150);
  lakePlane.localTransform.scale.set(2200, 1.0, 2200);
  lakePlane.castShadow = false;
  lakePlane.receiveShadow = true;
  lakePlane.updateMatrices();
  scene.add(lakePlane);

  // 3. Clean Architectural & Natural Materials (NO striped Minecraft blocks!)
  const deckMat = makePbrMaterial("Honed Basalt Terrace", tex.basaltDeck, [1, 1, 1], [3, 3], 0.85, 0);
  const timberMat = makePbrMaterial("Charred Cedar Louvers", tex.darkTimber, [1, 1, 1], [1, 2], 0.82, 0);
  const rockMat = makePbrMaterial("Alpine Granite Outcrop", tex.graniteRock, [1, 1, 1], [1, 1], 0.9, 0);
  const steelMat = makeSolidMaterial("Anodized Dark Bronze Steel", [0.065, 0.062, 0.06], 0.36, 0.85);
  const mirrorBasinMat = makeSolidMaterial("Dark Slate Reflection Pool", [0.028, 0.034, 0.04], 0.07, 0.05);
  const barkMat = makeSolidMaterial("Alpine Spruce Bark", [0.065, 0.046, 0.034], 0.92, 0.0);
  const pineNeedleMat = makeSolidMaterial("Subalpine Spruce Needles", [0.022, 0.045, 0.022], 0.9, 0.0);
  const pineDarkMat = makeSolidMaterial("Deep Pine Canopy", [0.016, 0.036, 0.02], 0.92, 0.0);

  const glassMat = new StandardMaterial();
  glassMat.name = "Smoked Low-Iron Vista Glass";
  glassMat.diffuse_color.set(0.08, 0.14, 0.18, 0.2);
  glassMat.roughness_factor = 0.04;
  glassMat.metallic_factor = 0.06;
  glassMat.transparency_mode = 2;
  glassMat.draw_side = DrawSide.Double;

  const lanternGlassMat = new StandardMaterial();
  lanternGlassMat.name = "Warm Lantern Diffuser";
  lanternGlassMat.diffuse_color.set(0.25, 0.16, 0.08, 1);
  lanternGlassMat.emissive_factor.set(0.5, 0.24, 0.07, 1);
  lanternGlassMat.roughness_factor = 0.4;

  const unitBox = new BoxGeometry(1, 1, 1);
  const y0 = LOOKOUT_ELEVATION;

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

  // 4. Sleek Minimalist Mountain Lookout Pavilion cantilevered over the alpine ridge
  // Main dark honed basalt deck (20 m x 15 m) + recessed steel fascia + cliff foundation plinth
  addBox("Lookout Terrace Deck", 0, y0 - 0.24, 0, 20.0, 0.48, 15.0, deckMat, true);
  addBox("Lookout Steel Fascia", 0, y0 - 0.56, 0, 20.3, 0.24, 15.3, steelMat, true);
  addBox("Lookout Concrete Pier", 0, y0 - 4.8, 1.2, 16.5, 8.4, 12.2, rockMat, true);

  // Quiet flush dark reflecting pool embedded in the terrace (SSSR + future W7 rain ripples)
  addBox("Reflecting Pool Water", -1.2, y0 + 0.02, -1.8, 7.6, 0.05, 5.4, mirrorBasinMat, false);
  addBox("Pool Coping N", -1.2, y0 + 0.06, -4.55, 7.9, 0.12, 0.16, steelMat, true);
  addBox("Pool Coping S", -1.2, y0 + 0.06, 0.95, 7.9, 0.12, 0.16, steelMat, true);
  addBox("Pool Coping W", -5.08, y0 + 0.06, -1.8, 0.16, 0.12, 5.66, steelMat, true);
  addBox("Pool Coping E", 2.68, y0 + 0.06, -1.8, 0.16, 0.12, 5.66, steelMat, true);

  // Architectural East Timber-and-Steel Slatted Pergola (open sky to the North/West,
  // razor-sharp slender louvers on the East to carve crisp VSM volumetric God Rays across the terrace!)
  const postZs = [6.2, 2.2, -1.8, -5.8];
  for (let i = 0; i < postZs.length; i++) {
    const pz = postZs[i]!;
    addBox(`Pergola Steel Post Inner ${i}`, 4.6, y0 + 2.35, pz, 0.22, 4.7, 0.22, steelMat, true);
    addBox(`Pergola Steel Post Outer ${i}`, 9.4, y0 + 2.35, pz, 0.22, 4.7, 0.22, steelMat, true);
  }
  // Slender steel perimeter beams
  addBox("Pergola Beam Inner", 4.6, y0 + 4.78, 0.2, 0.24, 0.28, 13.2, steelMat, true);
  addBox("Pergola Beam Outer", 9.4, y0 + 4.78, 0.2, 0.24, 0.28, 13.2, steelMat, true);
  // Overhead architectural cedar pergola louvers (carve crisp diagonal light curtains in dawn mist!)
  for (let z = -6.0; z <= 6.2; z += 0.85) {
    addBox(`Pergola Louver z=${z.toFixed(2)}`, 7.0, y0 + 4.92, z, 5.2, 0.22, 0.16, timberMat, true);
  }
  // Vertical timber privacy/shadow screen slats along the East flank (z = -5.8..+6.2)
  for (let z = -5.4; z <= 5.8; z += 0.78) {
    addBox(`East Screen Slat z=${z.toFixed(2)}`, 9.4, y0 + 2.35, z, 0.1, 4.5, 0.18, timberMat, true);
  }
  // Rear sheltered canopy roof slab (z = +3.4..+7.4, ready for W5 rain occlusion!)
  addBox("Rear Shelter Canopy", -1.5, y0 + 4.82, 5.4, 12.6, 0.28, 4.2, steelMat, true);
  addBox("Rear Shelter Post W", -7.5, y0 + 2.35, 6.4, 0.24, 4.7, 0.24, steelMat, true);
  addBox("Rear Shelter Post W2", -7.5, y0 + 2.35, 3.6, 0.24, 4.7, 0.24, steelMat, true);

  // Frameless smoked glass overlook balustrade along the north cliff edge (tests OIT + Fog!)
  addBox("Vista Glass Balustrade", -1.2, y0 + 0.58, -7.25, 16.8, 1.05, 0.05, glassMat, false);
  addBox("Vista Top Handrail", -1.2, y0 + 1.12, -7.25, 17.2, 0.05, 0.08, steelMat, true);
  for (const gx of [-9.4, -5.2, -1.0, 3.2, 7.2]) {
    addBox(`Vista Glass Stanchion ${gx}`, gx, y0 + 0.56, -7.25, 0.06, 1.12, 0.06, steelMat, true);
  }

  // 5. Three Refined Architectural Bronze Path Lanterns + Warm Amber PointLights
  const lanternCoords: readonly Vec3[] = [
    [-6.6, y0, -5.6],
    [3.8, y0, -5.6],
    [4.6, y0, 1.4]
  ];
  const lanterns: PointLight[] = [];
  for (let i = 0; i < lanternCoords.length; i++) {
    const [lx, ly, lz] = lanternCoords[i]!;
    addBox(`Lantern Base ${i}`, lx, ly + 0.42, lz, 0.26, 0.84, 0.26, steelMat, true);
    addBox(`Lantern Diffuser ${i}`, lx, ly + 0.98, lz, 0.2, 0.28, 0.2, lanternGlassMat, false);
    addBox(`Lantern Cap ${i}`, lx, ly + 1.16, lz, 0.3, 0.08, 0.3, steelMat, true);

    const pt = new PointLight();
    pt.position.set(lx, ly + 1.05, lz);
    pt.color.set(1.0, 0.62, 0.28);
    pt.intensity = 18;
    pt.distance = 32;
    pt.casts_shadow = false;
    scene.add(pt);
    lanterns.push(pt);
  }

  // 6. Sculpted Natural Granite Boulders & Cliff Outcrops framing the promontory
  const boulderGeoms = [buildBoulderGeometry(101), buildBoulderGeometry(202), buildBoulderGeometry(303)];
  const boulderPlacements: readonly (readonly [number, number, number, number, number, number])[] = [
    // [x, z, sx, sy, sz, rotY]
    [-12.5, -6.5, 4.2, 2.8, 3.6, 0.4],
    [-16.0, -13.0, 6.5, 4.4, 5.2, 1.2],
    [12.8, -8.5, 4.8, 3.2, 4.2, 2.1],
    [17.5, -16.5, 7.2, 4.6, 5.8, 0.8],
    [-8.5, -12.5, 3.4, 2.2, 2.9, 1.9],
    [8.2, -13.2, 3.8, 2.5, 3.2, 2.7],
    [-22.0, -24.0, 8.5, 5.5, 6.8, 0.3],
    [24.0, -28.0, 9.2, 5.8, 7.5, 1.5],
    [-14.5, 5.0, 4.6, 3.1, 3.8, 2.4],
    [14.2, 4.5, 4.2, 2.9, 3.5, 0.9]
  ];
  for (let i = 0; i < boulderPlacements.length; i++) {
    const [bx, bz, sx, sy, sz, ry] = boulderPlacements[i]!;
    const by = terrain.sampleHeight(bx, bz);
    const mesh = Mesh.from(boulderGeoms[i % boulderGeoms.length]!, rockMat);
    mesh.name = `Granite Outcrop ${i}`;
    mesh.position.set(bx, by + sy * 0.22, bz);
    mesh.localTransform.scale.set(sx, sy, sz);
    mesh.localTransform.quaternion.set(0, Math.sin(ry * 0.5), 0, Math.cos(ry * 0.5));
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.updateMatrices();
    scene.add(mesh);
  }

  // 7. Natural Subalpine Conifer / Spruce Treeline flanking the ridge (silhouettes + crisp VSM God Rays!)
  const canopyGeom = buildConiferCanopyGeometry();
  const trunkGeom = buildCylinderGeometry(0.24, 0.08, 7.8, 8);
  const treeCoords: readonly (readonly [number, number, number])[] = [
    // Western flanking grove (framing left edge without blocking central snow peak vista)
    [-16.5, -4.5, 1.25],
    [-21.5, -10.5, 1.45],
    [-14.5, -16.5, 1.15],
    [-26.0, -20.0, 1.6],
    [-34.0, -14.0, 1.5],
    [-20.0, -32.0, 1.55],
    [-31.0, -42.0, 1.75],
    [-46.0, -34.0, 1.85],
    [-17.5, 4.5, 1.3],
    [-24.0, 9.0, 1.45],
    // Eastern sun-side grove (dawn sun cuts right through these pines into the terrace mist!)
    [15.5, -3.5, 1.35],
    [19.5, -11.5, 1.55],
    [14.0, -19.5, 1.25],
    [25.5, -21.0, 1.65],
    [32.0, -12.0, 1.5],
    [22.0, -34.0, 1.7],
    [35.0, -38.0, 1.85],
    [45.0, -26.0, 1.75],
    [16.0, 6.5, 1.4],
    [23.0, 11.0, 1.5],
    // Lower slope conifers flanking the glacial lake drop-off (leave central sightline cleanly open!)
    [-22.0, -34.0, 1.4],
    [22.0, -38.0, 1.35],
    [-34.0, -64.0, 1.9],
    [34.0, -72.0, 2.0],
    [-54.0, -82.0, 2.1],
    [56.0, -88.0, 2.2]
  ];
  for (let i = 0; i < treeCoords.length; i++) {
    const [tx, tz, scale] = treeCoords[i]!;
    const ty = terrain.sampleHeight(tx, tz) - 0.5;
    const rotY = (i * 1.91) % (Math.PI * 2);

    const trunk = Mesh.from(trunkGeom, barkMat);
    trunk.name = `Spruce Trunk ${i}`;
    trunk.position.set(tx, ty, tz);
    trunk.localTransform.scale.set(scale, scale, scale);
    trunk.localTransform.quaternion.set(0, Math.sin(rotY * 0.5), 0, Math.cos(rotY * 0.5));
    trunk.castShadow = true;
    trunk.receiveShadow = true;
    trunk.updateMatrices();
    scene.add(trunk);

    const canopy = Mesh.from(canopyGeom, i % 2 === 0 ? pineNeedleMat : pineDarkMat);
    canopy.name = `Spruce Canopy ${i}`;
    canopy.position.set(tx, ty, tz);
    canopy.localTransform.scale.set(scale, scale * (0.95 + (i % 3) * 0.1), scale);
    canopy.localTransform.quaternion.set(0, Math.sin(rotY * 0.5), 0, Math.cos(rotY * 0.5));
    canopy.castShadow = true;
    canopy.receiveShadow = true;
    canopy.updateMatrices();
    scene.add(canopy);
  }

  // 8. Local ParticipatingMediaVolumes:
  //    (a) Courtyard & Pine-Ridge Morning Mist Bank (< 90 m) -> makes VSM God Rays through the pergola & pines POP!
  //    (b) Glacial Lake Valley Mist Bank (80..290 m) -> layered drifting valley fog inside Froxel range!
  const courtyardMist: ParticipatingMediaVolume = {
    transform: { matrix: makeMatrix(4, y0 + 2.5, -14, 58, 15, 52) },
    particle_spec: {
      scattering: [0.0085, 0.009, 0.0098],
      extinction: [0.0092, 0.0097, 0.0105],
      g: 0.72,
      radius: 0.0
    },
    fade_distance: 0.35,
    density: 0.85
  };
  const valleyMist: ParticipatingMediaVolume = {
    transform: { matrix: makeMatrix(0, 62, -195, 380, 92, 230) },
    particle_spec: {
      scattering: [0.0042, 0.0048, 0.0056],
      extinction: [0.0048, 0.0054, 0.0062],
      g: 0.65,
      radius: 0.0
    },
    fade_distance: 0.28,
    density: 0.8
  };

  scene.updateMatrices();

  const state: ShowcaseRuntimeState = {
    sunAzimuthDeg: 118,
    sunElevationDeg: 11.0,
    sunStrength: 1.85,
    hazeScale: 1.0,
    ozoneScale: 1.15,
    rayleighScale: 1.0,
    moonAzimuthDeg: 172,
    moonElevationDeg: 19.0,
    moonIntensity: 0.0,
    starIntensity: 0.0,
    skyLuminanceScale: 1.85,
    exposure: 4.2,
    bloom: true,
    fogEnabled: true,
    froxelEnabled: true,
    froxelQuality: "balanced",
    visibilityKm: 4.5,
    baseHeight: 152,
    heightFalloff: 0.022,
    secondDensity: 3.4,
    secondBaseHeight: 36,
    secondHeightFalloff: 0.036,
    phaseG: 0.72,
    noiseStrength: 0.45,
    noiseScale: 0.026,
    temporalBlend: 0.9,
    fogShadows: true,
    fogLocalLights: true,
    localVolumesEnabled: true,
    skyContribution: 0.85,
    lightShaftsEnabled: true,
    lightShaftsIntensity: 0.55,
    lightShaftsDecay: 0.94,
    lightShaftsDensity: 0.88,
    windDirectionDeg: 35,
    windSpeed: 7.0,
    windGust: 0.35,
    cloudsEnabled: true,
    cloudQuality: "balanced",
    cloudCoverage: 0.44,
    cloudType: 0.48,
    cirrusCoverage: 0.28,
    cloudBaseAltitude: 1350,
    cloudThickness: 2200,
    cloudDensityScale: 0.042,
    lanternIntensity: 6.0
  };

  let volumesAttached = false;

  function applyAll(): void {
    const env = scene.physical_environment;
    env.setSource("physical");
    env.setSolarEnabled(true);
    env.setSkyLuminanceScale(state.skyLuminanceScale);
    env.aerialPerspectiveEnabled = true;
    env.weather.configure({
      enabled: state.cloudsEnabled,
      quality: state.cloudQuality,
      coverage: state.cloudCoverage,
      cloudType: state.cloudType,
      cirrusCoverage: state.cirrusCoverage,
      cloudBaseAltitude: state.cloudBaseAltitude,
      cloudThickness: state.cloudThickness,
      densityScale: state.cloudDensityScale,
      shapeScale: 2400,
      detailScale: 380,
      erosionStrength: 0.58,
      curlStrength: 0.32,
      silverLiningBoost: 0.85,
      multiScatterBoost: 1.12,
      groundBounceScale: 0.30,
      weatherTileMeters: 16000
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
      groundAlbedo: [0.1, 0.1, 0.1]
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
      maxDistance: 14000,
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
        scene.volumetrics.add(courtyardMist);
        scene.volumetrics.add(valleyMist);
      } else {
        scene.volumetrics.remove(courtyardMist);
        scene.volumetrics.remove(valleyMist);
      }
      volumesAttached = wantVolumes;
    }

    const emissiveGain = Math.min(0.8, Math.max(0.02, state.lanternIntensity * 0.02));
    lanternGlassMat.emissive_factor.set(emissiveGain * 1.0, emissiveGain * 0.45, emissiveGain * 0.14, 1);
    for (const pt of lanterns) {
      pt.intensity = state.lanternIntensity;
    }
  }

  function updateDynamic(timeSeconds: number): void {
    scene.physical_environment.setTimeSeconds(timeSeconds);
    if (state.lanternIntensity > 0.5) {
      for (let i = 0; i < lanterns.length; i++) {
        const flicker = 0.95 + 0.05 * Math.sin(timeSeconds * (4.1 + i * 1.3) + i * 2.1);
        lanterns[i]!.intensity = state.lanternIntensity * flicker;
      }
    }
  }

  applyAll();
  return { scene, state, terrainHeight: terrain.sampleHeight, applyAll, updateDynamic };
}

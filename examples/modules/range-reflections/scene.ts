/**
 * M4 Dedicated Proving Ground (`docs/modules/M4-reflections-and-roughness.md`).
 *
 * Textureless diagnostic range isolating Hybrid Specular Reflections & Full-Roughness Continuity
 * (GI + Hybrid Reflections + VBAO ON, Fog OFF by default):
 *   1. `roughness-ramp`           (x=0,   z=0)   : 11-stop metal & dielectric roughness ramp
 *                                                  (r = 0.002..0.90), direct upright + 75 deg grazing floor.
 *   2. `offscreen-hitlight`       (x=34,  z=0)   : 100% off-screen sunlit high-contrast bars + red wall
 *                                                  reflected in r = 0.02 / 0.15 / 0.35 mirrors (MTF50 & HitLight).
 *   3. `clearcoat-curved-extreme` (x=-34, z=0)   : Dual-lobe clearcoat (r_coat=0.02 + r_base=0.15/0.35/0.55) +
 *                                                  curved chrome sphere/cylinder + mirror-facing-mirror + 1px light strip.
 *   4. `overflow-hall`            (x=0,   z=-34) : >92% screen low-roughness mirror/wet corridor (>98,304 CWBVH hits)
 *                                                  + 60 FPS low-angle dynamic sweep (1.0x & 0.67x).
 *   5. `dynamic-mirror-cross`     (x=34,  z=-34) : Static mirror + chrome sphere + clearcoat panel with fast-crossing
 *                                                  emissive panel, solid colored box, and toggling local light.
 *   6. `closed-furnace`           (x=-34, z=-34) : T3 sealed isothermal cavity (rho=0.5, Le=0.5 => L=1.000) with
 *                                                  14 metal/dielectric/dual-lobe-clearcoat spheres across r in [0.002, 0.70].
 */
import {
  Mesh,
  PointLight,
  Scene,
  StandardMaterial,
  Texture,
  TextureImage
} from "../../../engine/src/index.ts";
import { Attribute } from "../../../engine/src/geometry/Attribute.ts";
import { Geometry } from "../../../engine/src/geometry/Geometry.ts";
import { GeometryAttribute } from "../../../engine/src/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "../../../engine/src/geometry/GeometryBuilder.ts";
import { Sampler2D } from "../../../engine/src/texture/Sampler2D.ts";

type Triple = readonly [number, number, number];

export interface M4ViewPose {
  readonly label: string;
  readonly position: Triple;
  readonly target: Triple;
  readonly defaultPreset: M4LightPreset;
}

export type M4ViewId =
  | "roughness-ramp"
  | "offscreen-hitlight"
  | "clearcoat-curved-extreme"
  | "overflow-hall"
  | "overflow-hall-end"
  | "dynamic-mirror-cross"
  | "closed-furnace";

export type M4LightPreset =
  | "sun-refl"
  | "offscreen-sun"
  | "overflow-sun"
  | "dynamic-cross"
  | "furnace";

export const M4_ROUGHNESS_STOPS: readonly number[] = Object.freeze([
  0.002, 0.05, 0.12, 0.20, 0.25, 0.30, 0.35, 0.45, 0.55, 0.70, 0.90
]);

export const M4_VIEWS: Readonly<Record<M4ViewId, M4ViewPose>> = Object.freeze({
  "roughness-ramp": {
    label: "1. 全粗糙度阶梯（0.002–0.90 金属/电介质 · 直视 + 75° 掠射）",
    position: [0.0, 1.55, 5.4],
    target: [0.0, 1.05, -2.5],
    defaultPreset: "sun-refl"
  },
  "offscreen-hitlight": {
    label: "2. 100% 屏外强对比条纹/红墙倒影（r=0.02/0.15/0.35 · MTF50）",
    position: [34.0, 1.85, 2.2],
    target: [34.0, 1.75, -3.8],
    defaultPreset: "offscreen-sun"
  },
  "clearcoat-curved-extreme": {
    label: "3. 双瓣清漆 · 曲面铬球/柱 · 镜对镜 · 1px 高亮灯条",
    position: [-34.0, 1.85, 4.6],
    target: [-34.0, 1.45, -2.5],
    defaultPreset: "sun-refl"
  },
  "overflow-hall": {
    label: "4. 满屏镜面/湿地溢出走廊（>98,304 CWBVH 命中压力）",
    position: [0.0, 0.72, -26.4],
    target: [0.0, 1.25, -42.5],
    defaultPreset: "overflow-sun"
  },
  "overflow-hall-end": {
    label: "4B. 满屏镜面走廊动态扫镜终点",
    position: [0.45, 0.62, -30.5],
    target: [-0.35, 1.35, -42.5],
    defaultPreset: "overflow-sun"
  },
  "dynamic-mirror-cross": {
    label: "5. 60 FPS 动态自发光/彩色物体横穿镜面 + 开关灯",
    position: [34.0, 1.75, -28.6],
    target: [34.0, 1.45, -36.8],
    defaultPreset: "dynamic-cross"
  },
  "closed-furnace": {
    label: "6. T3 全封闭腔体多跳白炉（14 颗金属/电介质/双瓣清漆球）",
    position: [-34.0, 3.0, -28.4],
    target: [-34.0, 3.0, -34.8],
    defaultPreset: "furnace"
  }
});

export interface M4DynamicState {
  shutterAuto: boolean;
  movingBox: boolean;
  alcoveLightOrbit: boolean;
  specularRibbonSweep: boolean;
}

export interface M4FurnaceSphereMeta {
  readonly name: string;
  readonly center: Triple;
  readonly radius: number;
  readonly roughness: number;
  readonly metallic: number;
  readonly clearcoat: number;
  readonly clearcoatRoughness: number;
}

export interface M4RampStripMeta {
  readonly name: string;
  readonly kind: "metal-direct" | "dielectric-direct" | "metal-grazing" | "dielectric-grazing";
  readonly roughness: number;
  readonly center: Triple;
  readonly size: Triple;
}

export const M4_DEFAULT_SUN = Object.freeze({ elevationDeg: 38, azimuthDeg: 32, intensity: 3.4 });

// ------------------------------------------------------------------------------------------- geometry helpers

function makeConstantEnvTexture(halfValue: number): Texture {
  const sampler = Sampler2D.uint16(4, 16, 16);
  sampler.data.fill(halfValue);
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 2;
  return Texture.from(image);
}

function boxGeometry(name: string, sx: number, sy: number, sz: number): Geometry {
  const half = [sx / 2, sy / 2, sz / 2];
  const P: number[] = [];
  const N: number[] = [];
  const UV: number[] = [];
  const I: number[] = [];
  const faces: { n: Triple; u: Triple; v: Triple }[] = [
    { n: [1, 0, 0], u: [0, 0, -1], v: [0, -1, 0] },
    { n: [-1, 0, 0], u: [0, 0, 1], v: [0, -1, 0] },
    { n: [0, 1, 0], u: [1, 0, 0], v: [0, 0, 1] },
    { n: [0, -1, 0], u: [1, 0, 0], v: [0, 0, -1] },
    { n: [0, 0, 1], u: [1, 0, 0], v: [0, -1, 0] },
    { n: [0, 0, -1], u: [-1, 0, 0], v: [0, -1, 0] }
  ];
  const dot = (a: Triple, b: readonly number[]) => a[0] * b[0]! + a[1] * b[1]! + a[2] * b[2]!;
  for (const f of faces) {
    const hn = Math.abs(dot(f.n, half));
    const hu = Math.abs(dot(f.u, half));
    const hv = Math.abs(dot(f.v, half));
    const base = P.length / 3;
    const corners: [number, number][] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    for (const [a, b] of corners) {
      P.push(
        f.n[0] * hn + f.u[0] * a * hu + f.v[0] * b * hv,
        f.n[1] * hn + f.u[1] * a * hu + f.v[1] * b * hv,
        f.n[2] * hn + f.u[2] * a * hu + f.v[2] * b * hv
      );
      N.push(f.n[0], f.n[1], f.n[2]);
      UV.push((a + 1) * 0.5, (b + 1) * 0.5);
    }
    I.push(base, base + 2, base + 1, base, base + 3, base + 2);
  }
  const builder = new GeometryBuilder();
  builder.name = name;
  builder.index = Attribute.from(new Uint32Array(I), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(P), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(N), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(UV), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `m4:${name}` }));
}

function sphereGeometry(name: string, radius: number, segU = 56, segV = 28): Geometry {
  const P: number[] = [];
  const N: number[] = [];
  const UV: number[] = [];
  const I: number[] = [];
  for (let v = 0; v <= segV; v++) {
    const phi = (v / segV) * Math.PI;
    const sinP = Math.sin(phi);
    const cosP = Math.cos(phi);
    for (let u = 0; u <= segU; u++) {
      const theta = (u / segU) * Math.PI * 2;
      const nx = sinP * Math.cos(theta);
      const ny = cosP;
      const nz = sinP * Math.sin(theta);
      P.push(nx * radius, ny * radius, nz * radius);
      N.push(nx, ny, nz);
      UV.push(u / segU, v / segV);
    }
  }
  const ring = segU + 1;
  for (let v = 0; v < segV; v++) {
    for (let u = 0; u < segU; u++) {
      const a = v * ring + u;
      const b = a + 1;
      const c = a + ring;
      const d = c + 1;
      if (v > 0) I.push(a, b, c);
      if (v < segV - 1) I.push(b, d, c);
    }
  }
  const builder = new GeometryBuilder();
  builder.name = name;
  builder.index = Attribute.from(new Uint32Array(I), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(P), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(N), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(UV), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `m4:${name}` }));
}

function cylinderGeometry(name: string, radius: number, height: number, segU = 48): Geometry {
  const P: number[] = [];
  const N: number[] = [];
  const UV: number[] = [];
  const I: number[] = [];
  const halfH = height * 0.5;
  for (let yIdx = 0; yIdx <= 1; yIdx++) {
    const y = yIdx === 0 ? -halfH : halfH;
    for (let u = 0; u <= segU; u++) {
      const theta = (u / segU) * Math.PI * 2;
      const nx = Math.cos(theta);
      const nz = Math.sin(theta);
      P.push(nx * radius, y, nz * radius);
      N.push(nx, 0, nz);
      UV.push(u / segU, yIdx);
    }
  }
  const ring = segU + 1;
  for (let u = 0; u < segU; u++) {
    const a = u;
    const b = u + 1;
    const c = ring + u;
    const d = ring + u + 1;
    I.push(a, c, b, b, c, d);
  }
  // Top and bottom caps
  for (const dir of [-1, 1] as const) {
    const y = dir * halfH;
    const centerIdx = P.length / 3;
    P.push(0, y, 0);
    N.push(0, dir, 0);
    UV.push(0.5, 0.5);
    const startIdx = P.length / 3;
    for (let u = 0; u <= segU; u++) {
      const theta = (u / segU) * Math.PI * 2;
      const x = Math.cos(theta) * radius;
      const z = Math.sin(theta) * radius;
      P.push(x, y, z);
      N.push(0, dir, 0);
      UV.push(0.5 + 0.5 * Math.cos(theta), 0.5 + 0.5 * Math.sin(theta));
    }
    for (let u = 0; u < segU; u++) {
      if (dir > 0) I.push(centerIdx, startIdx + u + 1, startIdx + u);
      else I.push(centerIdx, startIdx + u, startIdx + u + 1);
    }
  }
  const builder = new GeometryBuilder();
  builder.name = name;
  builder.index = Attribute.from(new Uint32Array(I), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(P), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(N), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(UV), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `m4:${name}` }));
}

interface MatSpec {
  readonly color: Triple;
  readonly roughness: number;
  readonly metallic?: number;
  readonly specularFactor?: number;
  readonly emissive?: Triple;
  readonly clearcoat?: number;
  readonly clearcoatRoughness?: number;
}

export function createM4ReflectionsScene() {
  const scene = new Scene();
  const blackEnv = makeConstantEnvTexture(0x0000);
  const neutralEnv = makeConstantEnvTexture(0x3c00);
  scene.lights.environment = neutralEnv;
  scene.physical_environment.setSource("physical");
  scene.physical_environment.setSkyIblScale(1.0);

  let meshCount = 0;
  let activePreset: M4LightPreset = "sun-refl";
  let sunDir: Triple = [0.42, 0.62, 0.66];
  const furnaceSpheres: M4FurnaceSphereMeta[] = [];
  const rampStrips: M4RampStripMeta[] = [];

  const matCache = new Map<string, StandardMaterial>();
  function makeMat(name: string, spec: MatSpec): StandardMaterial {
    const existing = matCache.get(name);
    if (existing) return existing;
    const mat = new StandardMaterial();
    mat.name = name;
    mat.diffuse_color.set(spec.color[0], spec.color[1], spec.color[2], 1);
    mat.roughness_factor = spec.roughness;
    mat.metallic_factor = spec.metallic ?? 0;
    if (spec.specularFactor !== undefined) {
      mat.specular_factor = spec.specularFactor;
    }
    if (spec.emissive !== undefined) {
      mat.emissive_factor.set(spec.emissive[0], spec.emissive[1], spec.emissive[2], 1);
    }
    if (spec.clearcoat !== undefined) {
      mat.clearcoat_factor = spec.clearcoat;
      mat.clearcoat_roughness_factor = spec.clearcoatRoughness ?? 0.02;
    }
    matCache.set(name, mat);
    return mat;
  }

  const geomCache = new Map<string, Geometry>();

  function getBoxGeom(sx: number, sy: number, sz: number): Geometry {
    const key = `box:${sx.toFixed(4)}:${sy.toFixed(4)}:${sz.toFixed(4)}`;
    let g = geomCache.get(key);
    if (!g) {
      g = boxGeometry(key, sx, sy, sz);
      geomCache.set(key, g);
    }
    return g;
  }

  function getSphereGeom(radius: number, segU = 48, segV = 24): Geometry {
    const key = `sph:${radius.toFixed(4)}:${segU}:${segV}`;
    let g = geomCache.get(key);
    if (!g) {
      g = sphereGeometry(key, radius, segU, segV);
      geomCache.set(key, g);
    }
    return g;
  }

  function addBox(
    name: string,
    pos: Triple,
    size: Triple,
    mat: StandardMaterial,
    rotYDeg = 0
  ): Mesh {
    const geom = getBoxGeom(size[0], size[1], size[2]);
    const mesh = Mesh.from(geom, mat);
    mesh.name = name;
    mesh.position.set(pos[0], pos[1], pos[2]);
    if (rotYDeg !== 0) {
      const half = (rotYDeg * Math.PI) / 360;
      mesh.localTransform.quaternion.set(0, Math.sin(half), 0, Math.cos(half));
    }
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.updateMatrices();
    scene.add(mesh);
    meshCount++;
    return mesh;
  }

  function addSphere(name: string, center: Triple, radius: number, mat: StandardMaterial): Mesh {
    const geom = getSphereGeom(radius, 48, 24);
    const mesh = Mesh.from(geom, mat);
    mesh.name = name;
    mesh.position.set(center[0], center[1], center[2]);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.updateMatrices();
    scene.add(mesh);
    meshCount++;
    return mesh;
  }

  function addCylinder(name: string, center: Triple, radius: number, height: number, mat: StandardMaterial): Mesh {
    const geom = cylinderGeometry(name, radius, height, 48);
    const mesh = Mesh.from(geom, mat);
    mesh.name = name;
    mesh.position.set(center[0], center[1], center[2]);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.updateMatrices();
    scene.add(mesh);
    meshCount++;
    return mesh;
  }

  // Clean textureless structural materials
  const matWhiteMatte = makeMat("M4_WhiteMatte", { color: [0.84, 0.83, 0.80], roughness: 0.90 });
  const matMidGray = makeMat("M4_MidGray", { color: [0.42, 0.43, 0.45], roughness: 0.88 });
  const matDarkMatte = makeMat("M4_DarkMatte", { color: [0.05, 0.05, 0.055], roughness: 0.92 });
  const matScarlet = makeMat("M4_Scarlet", { color: [0.86, 0.06, 0.05], roughness: 0.86 });
  const matCobalt = makeMat("M4_Cobalt", { color: [0.07, 0.24, 0.82], roughness: 0.86 });
  const matOchre = makeMat("M4_Ochre", { color: [0.86, 0.56, 0.12], roughness: 0.84 });
  const matEmerald = makeMat("M4_Emerald", { color: [0.06, 0.68, 0.18], roughness: 0.86 });
  const matEmissiveWarm = makeMat("M4_EmissiveWarm", {
    color: [0.1, 0.1, 0.1],
    roughness: 0.9,
    emissive: [6.0, 5.2, 3.6]
  });
  const matEmissiveStrip = makeMat("M4_Emissive1pxStrip", {
    color: [0.1, 0.1, 0.1],
    roughness: 0.9,
    emissive: [24.0, 22.0, 18.0]
  });
  const matEmissiveCross = makeMat("M4_EmissiveCross", {
    color: [0.1, 0.1, 0.1],
    roughness: 0.9,
    emissive: [10.0, 8.2, 2.8]
  });

  // Mirror & glossy metallic materials
  const matMirror02 = makeMat("M4_Mirror_002", { color: [0.92, 0.92, 0.92], roughness: 0.02, metallic: 1.0 });
  const matMirror15 = makeMat("M4_Mirror_015", { color: [0.92, 0.92, 0.92], roughness: 0.15, metallic: 1.0 });
  const matMirror35 = makeMat("M4_Mirror_035", { color: [0.92, 0.92, 0.92], roughness: 0.35, metallic: 1.0 });
  const matSatin14 = makeMat("M4_Satin_014", { color: [0.90, 0.90, 0.91], roughness: 0.14, metallic: 1.0 });
  const matSatin16 = makeMat("M4_Satin_016", { color: [0.86, 0.87, 0.89], roughness: 0.16, metallic: 1.0 });

  // =========================================================================
  // BAY 1: `roughness-ramp` (x=0, z=0)
  // 11 metal + 11 dielectric strips (direct upright + 75 deg grazing floor) across r = 0.002..0.90
  // =========================================================================
  {
    // Base neutral plinth under the entire ramp gallery
    addBox("B1_SubFloor", [0, -0.25, 0.5], [14.0, 0.4, 18.0], matMidGray);
    addBox("B1_BackFrame", [0, 2.2, -4.45], [10.4, 4.6, 0.3], matDarkMatte);
    // High-contrast overhead cornice & colored ribs reflected in the grazing floor strips
    addBox("B1_HeaderScarlet", [-2.4, 3.85, -4.1], [3.0, 0.65, 0.35], matScarlet);
    addBox("B1_HeaderWhite", [0.0, 3.85, -4.1], [1.8, 0.65, 0.35], matWhiteMatte);
    addBox("B1_HeaderCobalt", [2.4, 3.85, -4.1], [3.0, 0.65, 0.35], matCobalt);
    addBox("B1_HeaderEmissive", [0.0, 4.35, -3.95], [6.8, 0.22, 0.22], matEmissiveWarm);
    // High-contrast sunlit geometric backdrop behind camera (z=+8.6) reflected in upright panels
    addBox("B1_BehindWallLeft", [-3.8, 2.1, 8.6], [3.6, 4.2, 0.4], matScarlet);
    addBox("B1_BehindWallMid", [0.0, 2.1, 8.6], [3.6, 4.2, 0.4], matWhiteMatte);
    addBox("B1_BehindWallRight", [3.8, 2.1, 8.6], [3.6, 4.2, 0.4], matCobalt);
    for (let i = -4; i <= 4; i++) {
      addBox(`B1_BehindBar_${i}`, [i * 1.15, 2.1, 8.25], [0.24, 4.0, 0.25], i % 2 === 0 ? matDarkMatte : matOchre);
    }
    // Side wing baffles to enrich grazing-angle horizontal reflections
    addBox("B1_LeftWing", [-5.4, 1.8, -0.5], [0.4, 3.6, 9.0], matOchre);
    addBox("B1_RightWing", [5.4, 1.8, -0.5], [0.4, 3.6, 9.0], matEmerald);

    const stepX = 0.68;
    const startX = -((M4_ROUGHNESS_STOPS.length - 1) * stepX) * 0.5;
    for (let i = 0; i < M4_ROUGHNESS_STOPS.length; i++) {
      const r = M4_ROUGHNESS_STOPS[i]!;
      const x = startX + i * stepX;
      const matM = makeMat(`M4_RampMetal_${i}`, { color: [0.92, 0.92, 0.92], roughness: r, metallic: 1.0 });
      const matD = makeMat(`M4_RampDiel_${i}`, { color: [0.07, 0.07, 0.08], roughness: r, metallic: 0.0 });

      // Direct-view upright metal panel (top row)
      addBox(`B1_MetalDirect_${i}`, [x, 2.52, -4.18], [0.62, 1.08, 0.12], matM);
      rampStrips.push({
        name: `metal-direct-r${r}`,
        kind: "metal-direct",
        roughness: r,
        center: [x, 2.52, -4.12],
        size: [0.62, 1.08, 0.12]
      });

      // Direct-view upright dielectric panel (middle row)
      addBox(`B1_DielDirect_${i}`, [x, 1.24, -4.18], [0.62, 1.08, 0.12], matD);
      rampStrips.push({
        name: `diel-direct-r${r}`,
        kind: "dielectric-direct",
        roughness: r,
        center: [x, 1.24, -4.12],
        size: [0.62, 1.08, 0.12]
      });

      // 75 deg grazing floor dielectric strip (far floor)
      addBox(`B1_DielGrazing_${i}`, [x, 0.0, -2.25], [0.62, 0.08, 2.2], matD);
      rampStrips.push({
        name: `diel-grazing-r${r}`,
        kind: "dielectric-grazing",
        roughness: r,
        center: [x, 0.04, -2.25],
        size: [0.62, 0.08, 2.2]
      });

      // 75 deg grazing floor metal strip (near floor)
      addBox(`B1_MetalGrazing_${i}`, [x, 0.0, 0.35], [0.62, 0.08, 2.5], matM);
      rampStrips.push({
        name: `metal-grazing-r${r}`,
        kind: "metal-grazing",
        roughness: r,
        center: [x, 0.04, 0.35],
        size: [0.62, 0.08, 2.5]
      });
    }
  }

  // =========================================================================
  // BAY 2: `offscreen-hitlight` (x=34, z=0)
  // 100% off-screen crisp geometric stripes + sunlit scarlet wall reflected in r=0.02/0.15/0.35 mirrors
  // =========================================================================
  {
    const bx = 34;
    // Continuous r=0.02 mirror floor + wide matte outer plinth (tests screen-edge seamlessness without horizon void)
    addBox("B2_OuterPlinth", [bx, -0.22, 0.8], [30.0, 0.24, 26.0], matMidGray);
    addBox("B2_MirrorFloor", [bx, -0.05, 0.0], [20.0, 0.1, 14.0], matMirror02);
    // Shaded canopy over the front mirror zone only (z in [-4.4, +1.8]) so off-screen wall at z=+5.2 gets full sun
    addBox("B2_FrontCanopy", [bx, 4.15, -1.3], [19.6, 0.3, 6.2], matMidGray);
    addBox("B2_BackBacking", [bx, 2.0, -4.05], [19.6, 4.2, 0.3], matDarkMatte);
    addBox("B2_SideLeft", [bx - 9.6, 2.0, -1.3], [0.4, 4.2, 6.2], matMidGray);
    addBox("B2_SideRight", [bx + 9.6, 2.0, -1.3], [0.4, 4.2, 6.2], matMidGray);

    // Three large textureless mirrors side by side (r = 0.02, 0.15, 0.35)
    addBox("B2_Mirror_r002", [bx - 2.65, 1.85, -3.82], [2.45, 3.1, 0.12], matMirror02);
    addBox("B2_Mirror_r015", [bx, 1.85, -3.82], [2.45, 3.1, 0.12], matMirror15);
    addBox("B2_Mirror_r035", [bx + 2.65, 1.85, -3.82], [2.45, 3.1, 0.12], matMirror35);

    // On-screen foreground reference pillar next to mirror edge (verifies on-screen Hi-Z <-> off-screen CWBVH seam)
    addBox("B2_OnScreenPillar", [bx - 4.15, 1.5, -1.4], [0.42, 3.0, 0.42], matCobalt);

    // 100% OFF-SCREEN target wall at z = +5.4 (3.2 m behind camera at z = +2.2), lit directly by offscreen-sun!
    // Mirror optics: camera (bx, 1.85, +2.2) -> left mirror center (bx-2.65, -3.76) reflects onto z=+5.14 at x = bx - 6.61;
    // right mirror center (bx+2.65) reflects onto x = bx + 6.61. Span full [-10, +10] width cleanly!
    addBox("B2_OffscreenWallBase", [bx, 2.2, 5.4], [20.4, 4.6, 0.4], matWhiteMatte);
    // Left section (reflected dead-center in r=0.02 mirror at bx-6.61): 8 razor-sharp vertical & horizontal MTF50 bars!
    for (let i = 0; i < 8; i++) {
      addBox(
        `B2_OffscreenMtfVBar_${i}`,
        [bx - 8.4 + i * 0.54, 2.35, 5.14],
        [0.25, 2.6, 0.14],
        i % 2 === 0 ? matDarkMatte : matScarlet
      );
    }
    for (let i = 0; i < 3; i++) {
      addBox(
        `B2_OffscreenMtfHBar_${i}`,
        [bx - 6.5, 0.42 + i * 0.34, 5.14],
        [4.2, 0.15, 0.14],
        i % 2 === 0 ? matDarkMatte : matCobalt
      );
    }
    // Center + Right section (reflected in r=0.15 and r=0.35 mirrors across x in [bx-3.2, bx+9.6]): sunlit scarlet wall + bands + shadow cornice
    addBox("B2_OffscreenScarletWall", [bx + 3.2, 2.1, 5.16], [12.4, 4.0, 0.12], matScarlet);
    addBox("B2_OffscreenWhiteBand1", [bx - 0.6, 2.1, 5.06], [1.1, 3.8, 0.12], matWhiteMatte);
    addBox("B2_OffscreenCobaltBand1", [bx + 2.2, 2.1, 5.06], [1.1, 3.8, 0.12], matCobalt);
    addBox("B2_OffscreenWhiteBand2", [bx + 5.6, 2.1, 5.06], [1.1, 3.8, 0.12], matWhiteMatte);
    addBox("B2_OffscreenCobaltBand2", [bx + 7.8, 2.1, 5.06], [1.1, 3.8, 0.12], matCobalt);
    // Protruding overhang casting a crisp physical sun shadow onto the off-screen target wall (tests HitLight DirectShadow!)
    addBox("B2_OffscreenShadowOverhang", [bx + 1.0, 3.75, 4.35], [16.8, 0.24, 1.4], matDarkMatte);
    addBox("B2_OffscreenEmissiveBar", [bx + 2.6, 0.85, 5.02], [9.6, 0.22, 0.10], matEmissiveWarm);
  }

  // =========================================================================
  // BAY 3: `clearcoat-curved-extreme` (x=-34, z=0)
  // Dual-lobe clearcoat (r_c=0.02, r_b=0.15/0.35/0.55) + curved chrome sphere/cyl + mirror-vs-mirror + 1px strip
  // =========================================================================
  {
    const bx = -34;
    addBox("B3_OuterPlinth", [bx, -0.35, 1.0], [26.0, 0.2, 24.0], matMidGray);
    addBox("B3_Floor", [bx, -0.15, 0.0], [11.0, 0.3, 12.0], matMidGray);
    addBox("B3_BackWall", [bx, 2.3, -4.4], [10.4, 4.6, 0.3], matWhiteMatte);
    addBox("B3_BackAccentL", [bx - 3.6, 2.3, -4.2], [2.0, 4.2, 0.15], matCobalt);
    addBox("B3_BackAccentR", [bx + 3.6, 2.3, -4.2], [2.0, 4.2, 0.15], matOchre);
    addBox("B3_BehindWall", [bx, 2.3, 7.6], [10.4, 4.6, 0.3], matScarlet);
    addBox("B3_BehindWhiteRib", [bx, 2.3, 7.35], [2.2, 4.2, 0.2], matWhiteMatte);

    // 3 Dual-Lobe Clearcoat materials (r_coat = 0.02, r_base = 0.15 / 0.35 / 0.55)
    const matCoat15 = makeMat("M4_Clearcoat_r15", {
      color: [0.68, 0.04, 0.04],
      metallic: 0.65,
      roughness: 0.15,
      clearcoat: 1.0,
      clearcoatRoughness: 0.02
    });
    const matCoat35 = makeMat("M4_Clearcoat_r35", {
      color: [0.88, 0.58, 0.14],
      metallic: 0.85,
      roughness: 0.35,
      clearcoat: 1.0,
      clearcoatRoughness: 0.02
    });
    const matCoat55 = makeMat("M4_Clearcoat_r55", {
      color: [0.26, 0.12, 0.05],
      metallic: 0.0,
      roughness: 0.55,
      clearcoat: 1.0,
      clearcoatRoughness: 0.02
    });

    // Clearcoat tilted upright panels + clearcoat spheres
    addBox("B3_CoatPanel_r15", [bx - 2.35, 1.95, -3.2], [1.65, 2.1, 0.14], matCoat15, 10);
    addBox("B3_CoatPanel_r35", [bx, 1.95, -3.35], [1.65, 2.1, 0.14], matCoat35, 0);
    addBox("B3_CoatPanel_r55", [bx + 2.35, 1.95, -3.2], [1.65, 2.1, 0.14], matCoat55, -10);

    addSphere("B3_CoatSphere_r15", [bx - 2.35, 0.46, -1.7], 0.44, matCoat15);
    addSphere("B3_CoatSphere_r35", [bx, 0.46, -1.7], 0.44, matCoat35);
    addSphere("B3_CoatSphere_r55", [bx + 2.35, 0.46, -1.7], 0.44, matCoat55);

    // Curved Chrome Sphere (R=0.56, r=0.02) & Satin Chrome Cylinder (R=0.30, r=0.14)
    addSphere("B3_ChromeSphere", [bx - 1.15, 1.15, -0.35], 0.56, matMirror02);
    addCylinder("B3_ChromeCylinder", [bx + 1.25, 1.15, -0.35], 0.30, 2.3, matSatin14);

    // Mirror-Facing-Mirror Pair (left & right opposing angled chrome mirrors -> multi-bounce reflection)
    addBox("B3_OpposingMirrorL", [bx - 4.35, 1.8, -0.8], [0.16, 3.2, 4.6], matMirror02, 10);
    addBox("B3_OpposingMirrorR", [bx + 4.35, 1.8, -0.8], [0.16, 3.2, 4.6], matMirror02, -10);

    // Ultra-narrow ~1 px high-luminance emissive light strip (firefly & energy preservation stress)
    addBox("B3_ThinLightStrip", [bx, 3.35, -0.4], [4.6, 0.022, 0.022], matEmissiveStrip);
    addBox("B3_ThinLightStripV", [bx - 3.6, 1.85, 1.2], [0.022, 2.6, 0.022], matEmissiveStrip);
  }

  // =========================================================================
  // BAY 4: `overflow-hall` (x=0, z=-34)
  // >92% screen coverage low-roughness mirror/wet corridor (>98,304 CWBVH hits) + dynamic sweep
  // =========================================================================
  {
    const hz = -34;
    const matHallFloor = makeMat("M4_HallWetFloor", { color: [0.85, 0.86, 0.88], roughness: 0.025, metallic: 0.85 });
    const matHallWallL = makeMat("M4_HallMirrorL", { color: [0.90, 0.90, 0.91], roughness: 0.025, metallic: 0.92 });
    const matHallWallR = makeMat("M4_HallMirrorR", { color: [0.88, 0.89, 0.90], roughness: 0.04, metallic: 0.88 });
    const matHallCeil = makeMat("M4_HallCeilGloss", { color: [0.82, 0.83, 0.85], roughness: 0.06, metallic: 0.78 });

    // Corridor enclosure: floor, walls, back mirror, slotted glossy ceiling
    addBox("B4_Floor", [0, -0.1, hz], [6.6, 0.2, 19.0], matHallFloor);
    addBox("B4_WallLeft", [-3.3, 2.1, hz], [0.2, 4.2, 19.0], matHallWallL);
    addBox("B4_WallRight", [3.3, 2.1, hz], [0.2, 4.2, 19.0], matHallWallR);
    addBox("B4_BackMirror", [0, 2.1, hz - 9.2], [6.6, 4.2, 0.2], matMirror02);
    // Glossy ceiling panels with skylight gaps
    for (let s = 0; s < 4; s++) {
      addBox(`B4_CeilPanel_${s}`, [0, 4.25, hz - 7.5 + s * 4.5], [6.6, 0.2, 2.8], matHallCeil);
    }
    // High-contrast architectural portal ribs along the corridor
    const ribMats = [matScarlet, matCobalt, matOchre, matWhiteMatte];
    for (let s = 0; s < 4; s++) {
      const rz = hz - 6.0 + s * 3.8;
      const m = ribMats[s % ribMats.length]!;
      addBox(`B4_RibL_${s}`, [-3.02, 2.1, rz], [0.28, 4.0, 0.32], m);
      addBox(`B4_RibR_${s}`, [3.02, 2.1, rz], [0.28, 4.0, 0.32], m);
      addBox(`B4_RibTop_${s}`, [0, 3.98, rz], [6.2, 0.28, 0.32], m);
    }
    // Bright sunlit off-screen geometric archway behind camera (z = -24.2) so back-facing reflections are vivid
    addBox("B4_BehindArchL", [-2.2, 2.1, hz + 9.8], [2.0, 4.2, 0.4], matScarlet);
    addBox("B4_BehindArchR", [2.2, 2.1, hz + 9.8], [2.0, 4.2, 0.4], matCobalt);
    addBox("B4_BehindArchTop", [0, 3.6, hz + 9.8], [6.6, 1.2, 0.4], matWhiteMatte);
    addBox("B4_BehindEmissive", [0, 2.2, hz + 9.55], [2.4, 0.35, 0.14], matEmissiveWarm);
  }

  // =========================================================================
  // BAY 5: `dynamic-mirror-cross` (x=34, z=-34)
  // Static mirror + chrome sphere + clearcoat panel + fast-crossing emissive panel & color box + toggling light
  // =========================================================================
  const d5x = 34;
  const d5z = -34;
  {
    addBox("B5_Floor", [d5x, -0.1, d5z], [11.0, 0.2, 12.0], matSatin16);
    addBox("B5_BackWall", [d5x, 2.2, d5z - 3.6], [10.4, 4.4, 0.3], matWhiteMatte);
    addBox("B5_SideL", [d5x - 5.1, 2.2, d5z], [0.3, 4.4, 11.4], matMidGray);
    addBox("B5_SideR", [d5x + 5.1, 2.2, d5z], [0.3, 4.4, 11.4], matMidGray);
    addBox("B5_BehindWall", [d5x, 2.2, d5z + 5.8], [10.4, 4.4, 0.3], matDarkMatte);
    addBox("B5_RoofFront", [d5x, 4.4, d5z - 2.0], [10.4, 0.25, 4.2], matMidGray);

    // Primary static reflectors
    addBox("B5_MainMirror", [d5x, 1.85, d5z - 3.35], [6.8, 3.3, 0.14], matMirror02);
    addSphere("B5_ChromeSphere", [d5x - 1.9, 0.65, d5z - 1.2], 0.56, matMirror02);
    const matDynCoat = makeMat("M4_DynClearcoat", {
      color: [0.68, 0.05, 0.05],
      metallic: 0.6,
      roughness: 0.25,
      clearcoat: 1.0,
      clearcoatRoughness: 0.02
    });
    addBox("B5_CoatPanel", [d5x + 2.25, 1.45, d5z - 1.45], [1.6, 2.2, 0.14], matDynCoat, -14);
  }

  const dynamicEmissivePanel = addBox(
    "B5_DynamicEmissivePanel",
    [d5x - 1.8, 1.65, d5z + 1.2],
    [0.85, 1.55, 0.14],
    matEmissiveCross
  );
  const dynamicColorBox = addBox(
    "B5_DynamicColorBox",
    [d5x + 1.6, 1.15, d5z + 0.6],
    [0.82, 0.82, 0.82],
    matCobalt
  );
  const dynamicRedSlab = addBox(
    "B5_DynamicRedSlab",
    [d5x + 0.1, 2.65, d5z + 1.9],
    [1.15, 0.72, 0.18],
    matScarlet
  );

  const dynamicCrossLight = new PointLight();
  dynamicCrossLight.name = "B5_DynamicToggleLight";
  dynamicCrossLight.color.set(1.0, 0.82, 0.55, 1.0);
  dynamicCrossLight.intensity = 0;
  dynamicCrossLight.distance = 0;
  dynamicCrossLight.radius = 0.14;
  dynamicCrossLight.casts_shadow = true;
  dynamicCrossLight.localTransform.position.set(d5x, 3.0, d5z - 0.6);
  dynamicCrossLight.updateMatrices();
  scene.add(dynamicCrossLight);

  // =========================================================================
  // BAY 6: `closed-furnace` (x=-34, z=-34)
  // T3 Sealed isothermal multi-bounce white furnace (wall rho=0.5, Le=0.5 => exact analytic L=1.000)
  // =========================================================================
  const fx = -34;
  const fy = 3.0;
  const fz = -34;
  const matCavityWall = makeMat("M4_FurnaceCavityWall", {
    color: [0.5, 0.5, 0.5],
    roughness: 1.0,
    metallic: 0.0,
    specularFactor: 0.0,
    emissive: [0.5, 0.5, 0.5]
  });
  {
    addBox("B6_Floor", [fx, -0.3, fz], [13.2, 0.6, 13.2], matCavityWall);
    addBox("B6_Ceiling", [fx, 6.3, fz], [13.2, 0.6, 13.2], matCavityWall);
    addBox("B6_WallBack", [fx, fy, fz - 6.3], [13.2, 6.6, 0.6], matCavityWall);
    addBox("B6_WallFront", [fx, fy, fz + 6.3], [13.2, 6.6, 0.6], matCavityWall);
    addBox("B6_WallLeft", [fx - 6.3, fy, fz], [0.6, 6.6, 13.2], matCavityWall);
    addBox("B6_WallRight", [fx + 6.3, fy, fz], [0.6, 6.6, 13.2], matCavityWall);

    const metalRoughs = [0.002, 0.12, 0.25, 0.40, 0.70];
    const dielRoughs = [0.002, 0.12, 0.25, 0.40, 0.70];
    const coatSpecs: readonly { name: string; m: number; r: number }[] = [
      { name: "CoatDiel_r015", m: 0, r: 0.15 },
      { name: "CoatDiel_r035", m: 0, r: 0.35 },
      { name: "CoatMetal_r015", m: 1, r: 0.15 },
      { name: "CoatMetal_r045", m: 1, r: 0.45 }
    ];

    const sphereR = 0.42;
    for (let i = 0; i < metalRoughs.length; i++) {
      const r = metalRoughs[i]!;
      const pos: Triple = [fx - 2.4 + i * 1.2, fy + 1.15, fz - 1.2];
      const name = `Metal_r${r}`;
      const m = makeMat(`M4_Furnace_${name}`, { color: [1.0, 1.0, 1.0], roughness: r, metallic: 1.0 });
      addSphere(`B6_${name}`, pos, sphereR, m);
      furnaceSpheres.push({ name, center: pos, radius: sphereR, roughness: r, metallic: 1, clearcoat: 0, clearcoatRoughness: 0 });
    }
    for (let i = 0; i < dielRoughs.length; i++) {
      const r = dielRoughs[i]!;
      const pos: Triple = [fx - 2.4 + i * 1.2, fy, fz - 1.2];
      const name = `Diel_r${r}`;
      const m = makeMat(`M4_Furnace_${name}`, { color: [1.0, 1.0, 1.0], roughness: r, metallic: 0.0 });
      addSphere(`B6_${name}`, pos, sphereR, m);
      furnaceSpheres.push({ name, center: pos, radius: sphereR, roughness: r, metallic: 0, clearcoat: 0, clearcoatRoughness: 0 });
    }
    for (let i = 0; i < coatSpecs.length; i++) {
      const sp = coatSpecs[i]!;
      const pos: Triple = [fx - 1.8 + i * 1.2, fy - 1.15, fz - 1.2];
      const m = makeMat(`M4_Furnace_${sp.name}`, {
        color: [1.0, 1.0, 1.0],
        roughness: sp.r,
        metallic: sp.m,
        clearcoat: 1.0,
        clearcoatRoughness: 0.02
      });
      addSphere(`B6_${sp.name}`, pos, sphereR, m);
      furnaceSpheres.push({
        name: sp.name,
        center: pos,
        radius: sphereR,
        roughness: sp.r,
        metallic: sp.m,
        clearcoat: 1.0,
        clearcoatRoughness: 0.02
      });
    }
  }

  // =========================================================================
  // Lighting presets & dynamic update
  // =========================================================================
  function setSun(elevationDeg: number, azimuthDeg: number, intensity: number = M4_DEFAULT_SUN.intensity): void {
    const e = (elevationDeg * Math.PI) / 180;
    const a = (azimuthDeg * Math.PI) / 180;
    sunDir = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
    scene.physical_environment.setSolarEnabled(intensity > 0.001);
    scene.physical_environment.setSun(sunDir, [1.474 * intensity, 1.8504 * intensity, 1.91198 * intensity]);
  }

  function setLampPower(power: number): void {
    dynamicCrossLight.intensity = Math.max(0, power);
    dynamicCrossLight.updateMatrices();
  }

  function setLightPreset(preset: string): void {
    const p: M4LightPreset =
      preset === "offscreen-sun" ||
      preset === "overflow-sun" ||
      preset === "dynamic-cross" ||
      preset === "furnace"
        ? preset
        : "sun-refl";
    activePreset = p;
    dynamicCrossLight.intensity = p === "dynamic-cross" ? 14 : 0;
    if (p === "furnace") {
      scene.lights.environment = blackEnv;
      scene.physical_environment.setSource("authored");
      scene.physical_environment.setSolarEnabled(false);
    } else if (p === "offscreen-sun") {
      // Sun shines from -Z toward +Z directly onto the 100% off-screen target wall at z=+5.2!
      scene.lights.environment = neutralEnv;
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSkyIblScale(1.0);
      setSun(32, 180, 4.0);
    } else if (p === "overflow-sun") {
      scene.lights.environment = neutralEnv;
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSkyIblScale(1.0);
      setSun(42, 165, 3.6);
    } else if (p === "dynamic-cross") {
      scene.lights.environment = neutralEnv;
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSkyIblScale(1.0);
      setSun(38, 25, 2.8);
    } else {
      scene.lights.environment = neutralEnv;
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSkyIblScale(1.0);
      setSun(M4_DEFAULT_SUN.elevationDeg, M4_DEFAULT_SUN.azimuthDeg, M4_DEFAULT_SUN.intensity);
    }
  }

  function updateDynamic(motionSeconds: number, state: M4DynamicState): void {
    // 1. High-speed crossing bright emissive panel in Bay 5
    const sweepActive = state.specularRibbonSweep || state.movingBox;
    const emX = sweepActive ? d5x - 2.3 + ((motionSeconds * 7.2) % 4.6) : d5x - 1.8;
    const emY = sweepActive ? 1.65 + Math.sin(motionSeconds * 5.0) * 0.35 : 1.65;
    dynamicEmissivePanel.position.set(emX, emY, d5z + 1.2);
    dynamicEmissivePanel.updateMatrices();

    // 2. High-speed crossing cobalt solid box & scarlet slab (opposite direction!)
    const boxX = state.movingBox ? d5x + 2.2 - ((motionSeconds * 6.4) % 4.4) : d5x + 1.6;
    dynamicColorBox.position.set(boxX, 1.15, d5z + 0.6);
    dynamicColorBox.updateMatrices();

    const redX = state.movingBox ? d5x - 2.0 + Math.sin(motionSeconds * 4.8) * 2.2 : d5x + 0.1;
    dynamicRedSlab.position.set(redX, 2.65, d5z + 1.9);
    dynamicRedSlab.updateMatrices();

    // 3. Switching / pulsing interior PointLight in Bay 5 (tests 0-frame mirror lighting response)
    if (activePreset === "dynamic-cross") {
      if (state.alcoveLightOrbit) {
        // Clean step toggle on/off every ~0.12 s (~7 frames) + gentle orbit
        const lightOn = Math.floor(motionSeconds * 8.0) % 2 === 0;
        const a = motionSeconds * 3.5;
        dynamicCrossLight.localTransform.position.set(d5x + Math.cos(a) * 1.4, 3.0, d5z - 0.6 + Math.sin(a) * 0.8);
        dynamicCrossLight.intensity = lightOn ? 18 : 0;
      } else {
        dynamicCrossLight.localTransform.position.set(d5x, 3.0, d5z - 0.6);
        dynamicCrossLight.intensity = 14;
      }
      dynamicCrossLight.updateMatrices();
    }
  }

  setLightPreset("sun-refl");

  return {
    scene,
    meshCount,
    furnaceSpheres,
    rampStrips,
    bounds: {
      min: [-42, -0.5, -44] as [number, number, number],
      max: [42, 6.8, 10] as [number, number, number]
    },
    getSunDir: () => sunDir,
    getPreset: () => activePreset,
    setSun,
    setLampPower,
    setLightPreset,
    updateDynamic
  };
}

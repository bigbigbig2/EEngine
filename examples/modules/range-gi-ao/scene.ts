/**
 * M3 Dedicated Proving Ground (`docs/modules/M3-ao-and-diffuse-gi.md`).
 *
 * Isolates Near-Field 32-bit VBAO & Multi-Bounce Diffuse GI (GI + VBAO ON, SSSR + Fog OFF by default):
 *   1. `cornell-slit`    (x=0,   z=0)   : Classic high color-bleed Cornell hall (red/emerald walls) +
 *                                         5 cm thin partition wall backlit by sun + 0.45 m narrow slit +
 *                                         3.5 cm (1-2 px) slender matte-black foreground pillar + switchable interior lamp.
 *   2. `vbao-crevices`   (x=26,  z=0)   : 90-degree sharp inner corner, 4/8/15 cm micro-stairs, 5 cm louver blinds,
 *                                         contact blocks, and clearcoat roughness 0.05 vs 0.45 spheres.
 *   3. `offscreen-bleed` (x=-26, z=0)   : Camera faces away from a huge sunlit scarlet wall behind it toward a shaded
 *                                         white ribbed wall + 5 cm thin-wall sealed dark alcove.
 *   4. `closed-furnace`  (x=0,   z=-28) : Sealed 10x6x10 m isothermal multi-bounce white furnace (wall rho=0.5, Le=0.5
 *                                         -> analytic L=1.000) + 6 passive albedo-1.0 dielectric/metal spheres.
 *   5. `dynamic-gi`      (x=26,  z=-28) : 60 FPS dynamic pavilion with sliding bright-red occlusion door, sliding roof
 *                                         skylight shutter, and orbiting interior warm PointLight.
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

export interface M3ViewPose {
  readonly label: string;
  readonly position: Triple;
  readonly target: Triple;
  readonly defaultPreset: M3LightPreset;
}

export type M3ViewId =
  | "cornell-slit"
  | "vbao-crevices"
  | "offscreen-bleed"
  | "closed-furnace"
  | "dynamic-gi";

export type M3LightPreset =
  | "sun-gi"
  | "cornell-lamp"
  | "offscreen-sun"
  | "furnace"
  | "dynamic-gi";

export const M3_VIEWS: Readonly<Record<M3ViewId, M3ViewPose>> = Object.freeze({
  "cornell-slit": {
    label: "1. Cornell 高色溢 · 5cm 薄墙窄缝 · 1px 细黑柱",
    position: [0.15, 2.05, 3.65],
    target: [0.05, 1.55, -2.8],
    defaultPreset: "sun-gi"
  },
  "vbao-crevices": {
    label: "2. 90° 内角 · 微阶梯 · 百叶 · 清漆粗糙度 VBAO",
    position: [28.6, 2.05, 3.85],
    target: [25.2, 1.05, -2.4],
    defaultPreset: "sun-gi"
  },
  "offscreen-bleed": {
    label: "3. 离屏强阳光红墙色溢 · 5cm 薄墙暗室",
    position: [-26.0, 2.0, 1.65],
    target: [-26.0, 1.65, -3.6],
    defaultPreset: "offscreen-sun"
  },
  "closed-furnace": {
    label: "4. T3 全封闭腔体多跳白炉（L=1.000）",
    position: [0.0, 3.0, -23.7],
    target: [0.0, 3.0, -28.0],
    defaultPreset: "furnace"
  },
  "dynamic-gi": {
    label: "5. 60 FPS 动态红推拉门 · 天窗遮板 · 移动灯",
    position: [26.2, 2.1, -24.0],
    target: [26.0, 1.55, -30.8],
    defaultPreset: "dynamic-gi"
  }
});

export interface M3DynamicState {
  shutterAuto: boolean;
  movingBox: boolean;
  alcoveLightOrbit: boolean;
  specularRibbonSweep: boolean;
}

export interface M3FurnaceSphereMeta {
  readonly name: string;
  readonly center: Triple;
  readonly radius: number;
  readonly roughness: number;
  readonly metallic: number;
}

export const M3_DEFAULT_SUN = Object.freeze({ elevationDeg: 40, azimuthDeg: 34, intensity: 3.4 });

// ------------------------------------------------------------------------------------------- helpers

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
  return new Geometry(builder.toSourceGeometry({ sourceId: `m3:${name}` }));
}

function sphereGeometry(name: string, radius: number, segU = 48, segV = 24): Geometry {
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
  return new Geometry(builder.toSourceGeometry({ sourceId: `m3:${name}` }));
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

export function createM3GiAoScene() {
  const scene = new Scene();
  const blackEnv = makeConstantEnvTexture(0x0000);
  const neutralEnv = makeConstantEnvTexture(0x3c00);
  scene.lights.environment = neutralEnv;
  scene.physical_environment.setSource("physical");
  scene.physical_environment.setSkyIblScale(1.0);

  let meshCount = 0;
  let activePreset: M3LightPreset = "sun-gi";
  let sunDir: Triple = [0.43, 0.64, 0.63];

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
      mat.clearcoat_roughness_factor = spec.clearcoatRoughness ?? 0.1;
    }
    matCache.set(name, mat);
    return mat;
  }

  function addBox(
    name: string,
    pos: Triple,
    size: Triple,
    mat: StandardMaterial,
    rotYDeg = 0
  ): Mesh {
    const geom = boxGeometry(name, size[0], size[1], size[2]);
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
    const geom = sphereGeometry(name, radius, 48, 24);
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

  // Shared diffuse-domain materials (high roughness to isolate M3 diffuse GI + VBAO cleanly from M4 glossy SSSR)
  const matPlaster = makeMat("M3_PlasterWhite", { color: [0.78, 0.76, 0.73], roughness: 0.90 });
  const matPureWhite = makeMat("M3_PureWhite", { color: [0.84, 0.84, 0.84], roughness: 0.90 });
  const matFloorStone = makeMat("M3_FloorStone", { color: [0.64, 0.62, 0.58], roughness: 0.88 });
  const matCornellRed = makeMat("M3_CornellRed", { color: [0.82, 0.08, 0.06], roughness: 0.92 });
  const matCornellGreen = makeMat("M3_CornellGreen", { color: [0.08, 0.72, 0.14], roughness: 0.92 });
  const matCobalt = makeMat("M3_CobaltBlue", { color: [0.12, 0.30, 0.78], roughness: 0.85 });
  const matOchre = makeMat("M3_WarmOchre", { color: [0.84, 0.56, 0.16], roughness: 0.85 });
  const matCharcoal = makeMat("M3_CharcoalPillar", { color: [0.025, 0.025, 0.025], roughness: 0.95, specularFactor: 0.1 });
  const matDarkSlate = makeMat("M3_DarkSlate", { color: [0.22, 0.24, 0.28], roughness: 0.88 });
  const matThinWall = makeMat("M3_ThinWall", { color: [0.72, 0.71, 0.69], roughness: 0.90 });
  const matCoatSmooth = makeMat("M3_CoatSmooth", {
    color: [0.18, 0.24, 0.38],
    roughness: 0.75,
    clearcoat: 1.0,
    clearcoatRoughness: 0.30
  });
  const matCoatRough = makeMat("M3_CoatRough", {
    color: [0.18, 0.24, 0.38],
    roughness: 0.75,
    clearcoat: 1.0,
    clearcoatRoughness: 0.85
  });

  // =========================================================================
  // BAY 1: `cornell-slit` (x=0, z=0)
  // High color-bleed Cornell hall + 5 cm thin partition wall + 1 px foreground black pillar + switchable lamp
  // =========================================================================
  {
    const cx = 0;
    const cz = 0;
    const w = 7.2;
    const h = 4.2;
    const d = 8.4;
    const wt = 0.4;
    // Floor
    addBox("B1_Floor", [cx, -0.2, cz], [w + wt * 2, 0.4, d + wt * 2], matFloorStone);
    // Left crimson wall & right emerald wall
    addBox("B1_WallLeft_Red", [cx - w / 2 - wt / 2, h / 2, cz], [wt, h, d + wt * 2], matCornellRed);
    addBox("B1_WallRight_Green", [cx + w / 2 + wt / 2, h / 2, cz], [wt, h, d + wt * 2], matCornellGreen);
    // Back & front enclosing walls (camera sits inside at z=+3.65; front wall behind camera closes cavity)
    addBox("B1_WallBack", [cx, h / 2, cz - d / 2 - wt / 2], [w + wt * 2, h, wt], matPlaster);
    addBox("B1_WallFront", [cx, h / 2, cz + d / 2 + wt / 2], [w + wt * 2, h, wt], matPlaster);
    // Roof with skylight opening on the left-center (x in [-2.6, 0.4], z in [-2.4, 0.8]) so sun hits red wall & floor
    addBox("B1_RoofBack", [cx, h + 0.2, cz - 3.3], [w + wt * 2, 0.4, 1.8], matPlaster);
    addBox("B1_RoofFront", [cx, h + 0.2, cz + 2.5], [w + wt * 2, 0.4, 3.4], matPlaster);
    addBox("B1_RoofRight", [cx + 2.0, h + 0.2, cz - 0.8], [3.2, 0.4, 3.2], matPlaster);
    addBox("B1_RoofLeftLip", [cx - 3.1, h + 0.2, cz - 0.8], [1.0, 0.4, 3.2], matPlaster);

    // 5 cm (0.05 m) thin partition wall separating sunlit left/center from shaded right alcove (tests 5cm thin-wall leak!)
    addBox("B1_ThinWall5cm", [cx + 1.55, 1.5, cz - 2.3], [0.05, 3.0, 2.8], matThinWall);
    // Horizontal 5 cm shelf jutting from back wall (narrow slit shadow & multi-bounce underneath)
    addBox("B1_ThinShelf5cm", [cx - 1.4, 2.15, cz - 3.55], [2.4, 0.05, 1.1], matThinWall);

    // Classic Cornell interior props
    addBox("B1_TallBox", [cx - 1.45, 1.05, cz - 2.2], [1.15, 2.1, 1.15], matPlaster, 22);
    addBox("B1_ShortBox", [cx + 0.25, 0.55, cz - 1.55], [1.05, 1.1, 1.05], matPlaster, -18);
    addSphere("B1_MatteSphere", [cx + 0.25, 1.55, cz - 1.55], 0.45, matPureWhite);
    addBox("B1_AlcoveBox", [cx + 2.55, 0.6, cz - 2.6], [0.9, 1.2, 0.9], matPlaster, 10);

    // 3.5 cm (0.035 m) slender dark foreground pillar (~2 px wide in front of sunlit back wall) for edge1LeakFrac <= 0.5%
    addBox("B1_ThinBlackPillar", [cx - 0.65, 1.75, cz + 0.85], [0.035, 3.5, 0.035], matCharcoal);
  }

  // Switchable interior warm PointLight in Bay 1 (for T_95% <= 2 frames switch-light test)
  const cornellLamp = new PointLight();
  cornellLamp.name = "B1_CornellLamp";
  cornellLamp.color.set(1.0, 0.82, 0.56, 1.0);
  cornellLamp.intensity = 0;
  cornellLamp.distance = 0;
  cornellLamp.radius = 0.14;
  cornellLamp.casts_shadow = true;
  cornellLamp.localTransform.position.set(0.4, 3.25, -1.8);
  cornellLamp.updateMatrices();
  scene.add(cornellLamp);

  // =========================================================================
  // BAY 2: `vbao-crevices` (x=26, z=0)
  // 90-degree inner corner, 4/8/15 cm micro-stairs, 5 cm louver blinds, contact blocks, clearcoat spheres
  // =========================================================================
  {
    const bx = 26;
    const bz = 0;
    const w = 9.0;
    const h = 4.4;
    const d = 9.0;
    // Courtyard ground & enclosing perimeter walls (no horizon leak, crisp 90° inner corners)
    addBox("B2_Floor", [bx, -0.2, bz], [w + 0.8, 0.4, d + 0.8], matFloorStone);
    addBox("B2_WallBack", [bx, h / 2, bz - d / 2 - 0.2], [w + 0.8, h, 0.4], matPlaster);
    addBox("B2_WallLeft", [bx - w / 2 - 0.2, h / 2, bz], [0.4, h, d + 0.8], matPlaster);
    addBox("B2_WallRight", [bx + w / 2 + 0.2, h / 2, bz], [0.4, h, d + 0.8], matPlaster);
    addBox("B2_WallFront", [bx, h / 2, bz + d / 2 + 0.2], [w + 0.8, h, 0.4], matPlaster);
    // Partial overhang on left-back to create shaded 90° inner corner lit purely by indirect bounce + sky
    addBox("B2_OverhangRoof", [bx - 1.5, h + 0.15, bz - 2.0], [6.0, 0.3, 5.0], matPlaster);

    // Micro-geometry stepped staircase (4 cm, 8 cm, 15 cm risers) right along the 90° corner
    addBox("B2_Step1_15cm", [bx - 2.3, 0.075, bz - 2.4], [2.4, 0.15, 2.2], matPureWhite);
    addBox("B2_Step2_15cm", [bx - 2.5, 0.225, bz - 2.6], [2.0, 0.15, 1.8], matPureWhite);
    addBox("B2_Step3_08cm", [bx - 2.7, 0.34, bz - 2.8], [1.6, 0.08, 1.4], matPureWhite);
    addBox("B2_Step4_08cm", [bx - 2.85, 0.42, bz - 2.95], [1.3, 0.08, 1.1], matPureWhite);
    addBox("B2_Step5_04cm", [bx - 3.0, 0.48, bz - 3.1], [1.0, 0.04, 0.8], matPureWhite);
    addBox("B2_Step6_04cm", [bx - 3.1, 0.52, bz - 3.2], [0.75, 0.04, 0.55], matPureWhite);

    // Louver blinds / slatted wall rack (12 horizontal 5 cm slats with 6 cm gaps along back wall)
    for (let i = 0; i < 12; i++) {
      addBox(
        `B2_Louver_${i}`,
        [bx + 0.6, 0.45 + i * 0.12, bz - 3.85],
        [2.6, 0.05, 0.18],
        matPlaster
      );
    }
    // Vertical backing frame & side stiles for louvers
    addBox("B2_LouverLeftStile", [bx - 0.72, 1.12, bz - 3.85], [0.08, 1.6, 0.22], matDarkSlate);
    addBox("B2_LouverRightStile", [bx + 1.92, 1.12, bz - 3.85], [0.08, 1.6, 0.22], matDarkSlate);

    // Small contact blocks resting cleanly on floor & step (6 cm - 16 cm micro-crevices)
    addBox("B2_CreviceBlockA", [bx - 0.8, 0.12, bz - 1.2], [0.24, 0.24, 0.24], matOchre, 15);
    addBox("B2_CreviceBlockB", [bx - 0.42, 0.07, bz - 1.05], [0.14, 0.14, 0.14], matCobalt, -25);
    addBox("B2_CreviceBlockC", [bx - 0.18, 0.04, bz - 1.18], [0.08, 0.08, 0.08], matPureWhite);
    // Wall-mounted micro-ribs along left wall (10 cm depth, 14 cm spacing -> intense micro-crevices)
    for (let i = 0; i < 6; i++) {
      addBox(
        `B2_WallRib_${i}`,
        [bx - 4.35, 1.55, bz - 3.4 + i * 0.42],
        [0.24, 2.2, 0.08],
        matPlaster
      );
    }

    // Two clearcoat spheres on low pedestals to verify real clearcoat roughness in Bitmask-GGX
    addBox("B2_Pedestal1", [bx + 0.9, 0.35, bz - 1.4], [0.55, 0.70, 0.55], matPlaster);
    addSphere("B2_CoatSmoothSphere", [bx + 0.9, 1.08, bz - 1.4], 0.38, matCoatSmooth);
    addBox("B2_Pedestal2", [bx + 2.05, 0.35, bz - 1.4], [0.55, 0.70, 0.55], matPlaster);
    addSphere("B2_CoatRoughSphere", [bx + 2.05, 1.08, bz - 1.4], 0.38, matCoatRough);
  }

  // =========================================================================
  // BAY 3: `offscreen-bleed` (x=-26, z=0)
  // Camera at z=+1.65 looking -z toward shaded white wall; HUGE sunlit scarlet wall behind camera at z=+3.4!
  // Plus a 5 cm thin-wall dark chamber on the right side (x in [-23.4, -21.8])
  // =========================================================================
  {
    const bx = -26;
    const bz = 0;
    const w = 8.4;
    const h = 4.6;
    const d = 8.0;
    addBox("B3_Floor", [bx, -0.2, bz], [w + 0.8, 0.4, d + 0.8], matFloorStone);
    // Shaded pure-white receiving wall in front of camera
    addBox("B3_BackWhiteWall", [bx, h / 2, bz - 3.8], [w + 0.8, h, 0.4], matPureWhite);
    // Side walls (neutral white so red bleed comes purely from the off-screen back-of-camera red wall!)
    addBox("B3_LeftWhiteWall", [bx - w / 2 - 0.2, h / 2, bz], [0.4, h, d + 0.8], matPlaster);
    addBox("B3_RightWhiteWall", [bx + w / 2 + 0.2, h / 2, bz], [0.4, h, d + 0.8], matPlaster);
    // GIANT off-screen sunlit SCARLET wall strictly BEHIND camera (at z = +3.5, facing -z)
    addBox("B3_OffscreenRedWall", [bx, h / 2, bz + 3.6], [w + 0.8, h, 0.4], matCornellRed);
    // Overhang roof covering ONLY the camera + receiving white wall (z in [-4.0, +0.6]) so the white wall
    // is 100% shadowed from direct sun while the scarlet wall behind camera (z=+3.6) gets blazing direct sun!
    addBox("B3_RoofShade", [bx, h + 0.2, bz - 1.7], [w + 0.8, 0.4, 4.8], matPlaster);

    // Receiving wall neutral architectural ribs + white matte sphere to clearly display off-screen red bounce
    for (let i = 0; i < 4; i++) {
      addBox(`B3_WhiteRib_${i}`, [bx - 2.6 + i * 1.15, 2.0, bz - 3.42], [0.16, 3.6, 0.36], matPureWhite);
    }
    addSphere("B3_WhiteReceiveSphere", [bx - 0.9, 0.85, bz - 2.2], 0.65, matPureWhite);
    addBox("B3_WhiteReceiveBox", [bx - 2.3, 0.55, bz - 1.9], [0.9, 1.1, 0.9], matPureWhite, 18);

    // 5 cm thin-wall sealed dark alcove on the right side (sunlight/red-bleed outside must NOT leak through 5 cm!)
    addBox("B3_DarkAlcove_ThinWall5cm", [bx + 1.55, 1.6, bz - 2.3], [0.05, 3.2, 2.6], matThinWall);
    addBox("B3_DarkAlcove_Roof5cm", [bx + 2.85, 3.225, bz - 2.3], [2.6, 0.05, 2.6], matThinWall);
    addBox("B3_DarkAlcove_FrontBaffle", [bx + 2.95, 1.6, bz - 1.0], [2.2, 3.2, 0.05], matThinWall);
    addBox("B3_DarkAlcove_InnerBox", [bx + 2.8, 0.55, bz - 2.5], [0.8, 1.1, 0.8], matPureWhite);
  }

  // =========================================================================
  // BAY 4: `closed-furnace` (x=0, z=-28)
  // Completely sealed 10x6x10 m isothermal multi-bounce white furnace (L_e=0.5, rho=0.5 -> L=1.000)
  // =========================================================================
  const furnaceSpheres: M3FurnaceSphereMeta[] = [];
  const matCavityWall = makeMat("M3_FurnaceWall_rho0.5_Le0.5", {
    color: [0.5, 0.5, 0.5],
    emissive: [0.0, 0.0, 0.0],
    roughness: 1.0,
    metallic: 0.0,
    specularFactor: 0.0
  });
  {
    const fx = 0;
    const fy = 3.0;
    const fz = -28;
    // 10m x 6m x 10m interior, 0.6m thick sealed walls
    addBox("B4_Floor", [fx, -0.3, fz], [11.2, 0.6, 11.2], matCavityWall);
    addBox("B4_Ceiling", [fx, 6.3, fz], [11.2, 0.6, 11.2], matCavityWall);
    addBox("B4_WallBack", [fx, fy, fz - 5.3], [11.2, 6.6, 0.6], matCavityWall);
    addBox("B4_WallFront", [fx, fy, fz + 5.3], [11.2, 6.6, 0.6], matCavityWall);
    addBox("B4_WallLeft", [fx - 5.3, fy, fz], [0.6, 6.6, 11.2], matCavityWall);
    addBox("B4_WallRight", [fx + 5.3, fy, fz], [0.6, 6.6, 11.2], matCavityWall);

    const specs: readonly { name: string; pos: Triple; r: number; m: number }[] = [
      { name: "Dielectric r=0.06", pos: [fx - 1.8, fy + 0.9, fz - 0.8], r: 0.06, m: 0 },
      { name: "Dielectric r=0.28", pos: [fx, fy + 0.9, fz - 0.8], r: 0.28, m: 0 },
      { name: "Dielectric r=0.75", pos: [fx + 1.8, fy + 0.9, fz - 0.8], r: 0.75, m: 0 },
      { name: "Metal r=0.06", pos: [fx - 1.8, fy - 0.9, fz - 0.8], r: 0.06, m: 1 },
      { name: "Metal r=0.28", pos: [fx, fy - 0.9, fz - 0.8], r: 0.28, m: 1 },
      { name: "Metal r=0.75", pos: [fx + 1.8, fy - 0.9, fz - 0.8], r: 0.75, m: 1 }
    ];
    for (const sp of specs) {
      const m = makeMat(`M3_Furnace_${sp.name.replace(/\s+/g, "_")}`, {
        color: [1.0, 1.0, 1.0],
        roughness: sp.r,
        metallic: sp.m
      });
      addSphere(`B4_${sp.name}`, sp.pos, 0.58, m);
      furnaceSpheres.push({
        name: sp.name,
        center: sp.pos,
        radius: 0.58,
        roughness: sp.r,
        metallic: sp.m
      });
    }
  }

  // =========================================================================
  // BAY 5: `dynamic-gi` (x=26, z=-28)
  // 60 FPS continuous dynamic pavilion: large bright-red sliding occlusion door + roof shutter + orbiting light
  // =========================================================================
  const d5x = 26;
  const d5z = -28;
  {
    const w = 8.4;
    const h = 4.4;
    const d = 8.6;
    addBox("B5_Floor", [d5x, -0.2, d5z], [w + 0.8, 0.4, d + 0.8], matFloorStone);
    addBox("B5_WallBack", [d5x, h / 2, d5z - d / 2 - 0.2], [w + 0.8, h, 0.4], matPureWhite);
    addBox("B5_WallFront", [d5x, h / 2, d5z + d / 2 + 0.2], [w + 0.8, h, 0.4], matPlaster);
    // Left wall with wide sunlit window opening (z in [-30.6, -27.2], y in [0.4, 3.6])
    addBox("B5_WallLeft_Back", [d5x - w / 2 - 0.2, h / 2, d5z - 3.45], [0.4, h, 1.7], matPlaster);
    addBox("B5_WallLeft_Front", [d5x - w / 2 - 0.2, h / 2, d5z + 2.55], [0.4, h, 3.5], matPlaster);
    addBox("B5_WallLeft_Lintel", [d5x - w / 2 - 0.2, 4.0, d5z - 0.9], [0.4, 0.8, 3.4], matPlaster);
    addBox("B5_WallRight", [d5x + w / 2 + 0.2, h / 2, d5z], [0.4, h, d + 0.8], matPlaster);
    // Roof with central skylight opening (x in [24.2, 27.8], z in [-30.4, -27.2])
    addBox("B5_RoofBack", [d5x, h + 0.2, d5z - 3.35], [w + 0.8, 0.4, 1.9], matPlaster);
    addBox("B5_RoofFront", [d5x, h + 0.2, d5z + 2.55], [w + 0.8, 0.4, 3.5], matPlaster);
    addBox("B5_RoofLeft", [d5x - 3.0, h + 0.2, d5z - 0.8], [2.4, 0.4, 3.2], matPlaster);
    addBox("B5_RoofRight", [d5x + 3.0, h + 0.2, d5z - 0.8], [2.4, 0.4, 3.2], matPlaster);

    // Static neutral receiver geometry inside Bay 5 so dynamic red door bounce & occlusion are unmistakable
    addBox("B5_StaticPedestal", [d5x + 1.15, 0.55, d5z - 2.45], [1.1, 1.1, 1.1], matPureWhite, -12);
    addSphere("B5_StaticSphere", [d5x + 1.15, 1.55, d5z - 2.45], 0.45, matPureWhite);
    addBox("B5_StaticPillar", [d5x + 2.75, 1.45, d5z - 1.5], [0.45, 2.9, 0.45], matPureWhite);
  }

  // Dynamic sliding bright-red occlusion door/box in Bay 5 (tests real dynamic bounce material, NO 0.35 fake fill!)
  const dynamicRedDoor = addBox(
    "B5_DynamicRedDoor",
    [d5x - 1.55, 1.35, d5z - 1.85],
    [0.24, 2.5, 2.2],
    matCornellRed
  );
  // Dynamic sliding overhead skylight shutter in Bay 5
  const dynamicRoofShutter = addBox(
    "B5_DynamicRoofShutter",
    [d5x - 2.8, 4.12, d5z - 0.8],
    [3.6, 0.14, 3.3],
    matDarkSlate
  );
  // Dynamic orbiting warm PointLight in Bay 5
  const dynamicBayLight = new PointLight();
  dynamicBayLight.name = "B5_DynamicOrbitLamp";
  dynamicBayLight.color.set(1.0, 0.78, 0.48, 1.0);
  dynamicBayLight.intensity = 0;
  dynamicBayLight.distance = 0;
  dynamicBayLight.radius = 0.14;
  dynamicBayLight.casts_shadow = true;
  dynamicBayLight.localTransform.position.set(d5x + 0.5, 2.8, d5z - 2.0);
  dynamicBayLight.updateMatrices();
  scene.add(dynamicBayLight);

  // =========================================================================
  // Lighting presets & dynamic update
  // =========================================================================
  function setSun(elevationDeg: number, azimuthDeg: number, intensity: number = M3_DEFAULT_SUN.intensity): void {
    const e = (elevationDeg * Math.PI) / 180;
    const a = (azimuthDeg * Math.PI) / 180;
    sunDir = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
    scene.physical_environment.setSolarEnabled(intensity > 0.001);
    scene.physical_environment.setSun(sunDir, [1.474 * intensity, 1.8504 * intensity, 1.91198 * intensity]);
  }

  function setLampPower(power: number): void {
    cornellLamp.intensity = Math.max(0, power);
    cornellLamp.updateMatrices();
  }

  function setLightPreset(preset: string): void {
    const p: M3LightPreset =
      preset === "cornell-lamp" ||
      preset === "offscreen-sun" ||
      preset === "furnace" ||
      preset === "dynamic-gi"
        ? preset
        : "sun-gi";
    activePreset = p;
    cornellLamp.intensity = p === "cornell-lamp" ? 18 : 0;
    dynamicBayLight.intensity = p === "dynamic-gi" ? 10 : 0;
    if (p === "furnace") {
      matCavityWall.emissive_factor.set(0.5, 0.5, 0.5, 1.0);
    } else {
      matCavityWall.emissive_factor.set(0.0, 0.0, 0.0, 1.0);
    }

    if (p === "furnace") {
      scene.lights.environment = blackEnv;
      scene.physical_environment.setSource("authored");
      scene.physical_environment.setSolarEnabled(false);
    } else if (p === "offscreen-sun") {
      // Sun comes from -z toward +z so it strikes the huge scarlet wall behind camera (at z=+3.6, normal=-z)
      // while the white receiving wall (z=-3.8) stays completely in roof shadow!
      scene.lights.environment = neutralEnv;
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSkyIblScale(1.0);
      setSun(36, 180, 4.2);
    } else if (p === "cornell-lamp") {
      // Pure interior lamp mode (dim sky, sun off) to test lamp bounce & switch-light response cleanly
      scene.lights.environment = blackEnv;
      scene.physical_environment.setSource("authored");
      scene.physical_environment.setSolarEnabled(false);
    } else {
      scene.lights.environment = neutralEnv;
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSkyIblScale(1.0);
      setSun(M3_DEFAULT_SUN.elevationDeg, M3_DEFAULT_SUN.azimuthDeg, M3_DEFAULT_SUN.intensity);
    }
  }

  function updateDynamic(motionSeconds: number, state: M3DynamicState): void {
    // 1. Sliding bright-red occlusion door in Bay 5 (oscillates smoothly across sunlit bay)
    const doorX = state.movingBox
      ? d5x - 1.55 + Math.sin(motionSeconds * 2.6) * 1.45
      : d5x - 1.55;
    const doorZ = state.movingBox
      ? d5z - 1.85 + Math.cos(motionSeconds * 2.6) * 0.65
      : d5z - 1.85;
    dynamicRedDoor.position.set(doorX, 1.35, doorZ);
    dynamicRedDoor.updateMatrices();

    // 2. Overhead skylight shutter in Bay 5 (slides from open x=-2.8 to closed x=0.0)
    const shutterSlide = state.shutterAuto
      ? 0.5 - 0.5 * Math.cos(motionSeconds * 2.1)
      : 0.0;
    dynamicRoofShutter.position.set(d5x - 2.8 + shutterSlide * 2.8, 4.12, d5z - 0.8);
    dynamicRoofShutter.updateMatrices();

    // 3. Orbiting warm PointLight in Bay 5
    if (activePreset === "dynamic-gi") {
      const a = motionSeconds * 2.4;
      const lx = state.alcoveLightOrbit ? d5x + 0.4 + Math.cos(a) * 1.35 : d5x + 0.5;
      const lz = state.alcoveLightOrbit ? d5z - 2.0 + Math.sin(a) * 1.05 : d5z - 2.0;
      const pulse = state.alcoveLightOrbit ? 0.7 + 0.3 * Math.sin(a * 1.5) : 1.0;
      dynamicBayLight.localTransform.position.set(lx, 2.8, lz);
      dynamicBayLight.intensity = 10 * pulse;
      dynamicBayLight.updateMatrices();
    }
  }

  setLightPreset("sun-gi");

  return {
    scene,
    meshCount,
    furnaceSpheres,
    bounds: {
      min: [-32, -0.5, -35] as [number, number, number],
      max: [33, 6.8, 8] as [number, number, number]
    },
    getSunDir: () => sunDir,
    getPreset: () => activePreset,
    setSun,
    setLampPower,
    setLightPreset,
    updateDynamic
  };
}

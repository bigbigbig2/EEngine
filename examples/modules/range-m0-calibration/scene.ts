/**
 * M0 Calibration Proving Ground (`docs/modules/M0-truth-and-roofline.md`).
 *
 * One dedicated, self-contained calibration range verifying every M0 truth-pipeline invariant 1:1 against pure native
 * Blender Cycles (`Principled BSDF` with zero engine-side OpenPBR hacks):
 *   1. `calibration` — Analytical room with white/red/green Lambert walls, calibrated GGX roughness patches, chrome +
 *      clearcoat spheres, Point / Spot / Rect lights, and physical sun/sky.
 *   2. `furnace`     — Isolated 13-sphere White Furnace energy-conservation rack (5 dielectric + 5 metallic + 3 clearcoat)
 *      with zero occluders under uniform linear 1.0 authored environment (`setLightPreset("furnace")`).
 *   3. `glass`       — Large alpha-blended glass partition (`transparency_mode = Transparent`, alpha = 0.35) directly in
 *      front of a high-contrast procedural checkerboard backdrop so G-6 (`post_translucency_hdr`) verifies 100% of
 *      pixels (`excludedTransparentFraction == 0`).
 *   4. `dynamic`     — 60 FPS concurrent motion view framing the moving rigid-body monolith (`movingBox`), orbiting local
 *      point light (`alcoveLightOrbit`), clearcoat/chrome reflections, and a linear >100 HDR emissive beacon (`[120, 100, 80]`).
 */
import {
  Mesh,
  PointLight,
  RectAreaLight,
  Scene,
  SpotLight,
  StandardMaterial,
  Texture,
  TextureImage,
  TransparencyMode
} from "../../../engine/src/index.ts";
import { Attribute } from "../../../engine/src/geometry/Attribute.ts";
import { Geometry } from "../../../engine/src/geometry/Geometry.ts";
import { GeometryAttribute } from "../../../engine/src/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "../../../engine/src/geometry/GeometryBuilder.ts";
import { Sampler2D } from "../../../engine/src/texture/Sampler2D.ts";
import { TextureFilterType } from "../../../engine/src/texture/TextureFilterType.ts";

type Triple = readonly [number, number, number];

export interface M0ViewPose {
  readonly label: string;
  readonly position: Triple;
  readonly target: Triple;
}

export type M0ViewId = "calibration" | "furnace" | "glass" | "dynamic";

export const M0_VIEWS: Readonly<Record<M0ViewId, M0ViewPose>> = Object.freeze({
  calibration: { label: "1. 解析光与纯 Principled 校准室", position: [-3.9, 1.8, 4.1], target: [0.6, 1.05, -1.6] },
  furnace: { label: "2. 白炉 13 球能量守恒架", position: [20.0, 1.5, 5.2], target: [20.0, 1.5, 0.0] },
  glass: { label: "3. 半透明玻璃 G-6 显像域核验", position: [0.4, 1.4, 4.2], target: [2.5, 1.2, 0.2] },
  // Orbit radius from [-1.8, 1.75, 3.0] around [0.4, 1.15, -0.9] is 4.48 m; sweeping +0.22*PI stays in x=[-3.78..-1.8], z=[0.7..3.0] (>1.2 m clear of all walls).
  dynamic: { label: "4. 60 FPS 运镜+刚体+动灯+HDR>100", position: [-1.8, 1.75, 3.0], target: [0.4, 1.15, -0.9] }
});

export interface M0DynamicState {
  shutterAuto: boolean;
  movingBox: boolean;
  alcoveLightOrbit: boolean;
  specularRibbonSweep: boolean;
}

export const M0_DEFAULT_SUN = Object.freeze({ elevationDeg: 38, azimuthDeg: 158, intensity: 2.2 });

// ------------------------------------------------------------------------------------------- procedural textures

function makeCheckerTexture(label: string, size: number, cells: number): Texture {
  const sampler = Sampler2D.uint8(4, size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cx = Math.floor((x / size) * cells);
      const cy = Math.floor((y / size) * cells);
      const bright = (cx + cy) % 2 === 0;
      const o = (y * size + x) * 4;
      const r = bright ? 232 : 34;
      const g = bright ? 228 : 42;
      const b = bright ? 216 : 58;
      sampler.data[o] = r;
      sampler.data[o + 1] = g;
      sampler.data[o + 2] = b;
      sampler.data[o + 3] = 255;
    }
  }
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 1; // sRGB
  const tex = Texture.from(image);
  tex.label = label;
  tex.wrapS = 1;
  tex.wrapT = 1;
  tex.minFilter = TextureFilterType.Linear;
  tex.magFilter = TextureFilterType.Linear;
  tex.mipmapFilter = TextureFilterType.Linear;
  return tex;
}

function makeConstantEnvTexture(halfValue: number): Texture {
  const sampler = Sampler2D.uint16(4, 16, 16);
  sampler.data.fill(halfValue);
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 2; // linear float16
  return Texture.from(image);
}

// ------------------------------------------------------------------------------------------- geometry

function boxGeometry(name: string, sx: number, sy: number, sz: number): Geometry {
  const half = [sx / 2, sy / 2, sz / 2];
  const P: number[] = [], N: number[] = [], UV: number[] = [], I: number[] = [];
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
    const hn = Math.abs(dot(f.n, half)), hu = Math.abs(dot(f.u, half)), hv = Math.abs(dot(f.v, half));
    const base = P.length / 3;
    const corners: [number, number][] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    const pts: number[][] = [];
    for (const [a, b] of corners) {
      const p = [0, 1, 2].map((k) => f.n[k]! * hn + f.u[k]! * a * hu + f.v[k]! * b * hv);
      pts.push(p);
      P.push(p[0]!, p[1]!, p[2]!);
      N.push(f.n[0], f.n[1], f.n[2]);
      UV.push(dot(f.u, p), dot(f.v, p));
    }
    const e1 = [0, 1, 2].map((k) => pts[1]![k]! - pts[0]![k]!), e2 = [0, 1, 2].map((k) => pts[2]![k]! - pts[0]![k]!);
    const c = [e1[1]! * e2[2]! - e1[2]! * e2[1]!, e1[2]! * e2[0]! - e1[0]! * e2[2]!, e1[0]! * e2[1]! - e1[1]! * e2[0]!];
    if (dot(f.n, c) >= 0) I.push(base, base + 1, base + 2, base, base + 2, base + 3);
    else I.push(base, base + 2, base + 1, base, base + 3, base + 2);
  }
  const builder = new GeometryBuilder();
  builder.name = name;
  builder.index = Attribute.from(new Uint32Array(I), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(P), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(N), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(UV), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `m0-cal-box-${name}` }));
}

function sphereGeometry(): Geometry {
  const cols = 64, rows = 32;
  const P: number[] = [], N: number[] = [], UV: number[] = [], I: number[] = [];
  for (let r = 0; r <= rows; r++) {
    const phi = (r / rows) * Math.PI;
    for (let c = 0; c <= cols; c++) {
      const th = (c / cols) * Math.PI * 2;
      const x = Math.sin(phi) * Math.cos(th), y = Math.cos(phi), z = Math.sin(phi) * Math.sin(th);
      P.push(x, y, z);
      N.push(x, y, z);
      UV.push(c / cols, r / rows);
    }
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c, b = a + cols + 1;
      if (r > 0) I.push(a, a + 1, b);
      if (r < rows - 1) I.push(a + 1, b + 1, b);
    }
  }
  const builder = new GeometryBuilder();
  builder.name = "M0 calibration sphere";
  builder.index = Attribute.from(new Uint32Array(I), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(P), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(N), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(UV), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: "m0-cal-sphere" }));
}

interface MatOpts {
  albedo?: Texture;
  uvScale?: readonly [number, number];
  emissive?: Triple;
  clearcoat?: number;
  clearcoatRoughness?: number;
  alpha?: number;
}

function makeMat(name: string, color: Triple, roughness: number, metallic = 0, o: MatOpts = {}): StandardMaterial {
  const m = new StandardMaterial();
  m.name = name;
  m.diffuse_color.set(color[0], color[1], color[2], o.alpha ?? 1);
  m.roughness_factor = roughness;
  m.metallic_factor = metallic;
  if (o.albedo) {
    m.texture_albedo = o.albedo;
    m.base_color_uv_scale = [o.uvScale?.[0] ?? 1, o.uvScale?.[1] ?? 1];
    m.base_color_uv_offset = [0, 0];
  }
  if (o.emissive) m.emissive_factor.set(o.emissive[0], o.emissive[1], o.emissive[2]);
  if (o.clearcoat !== undefined && o.clearcoat > 0) {
    m.clearcoat_factor = o.clearcoat;
    m.clearcoat_roughness_factor = o.clearcoatRoughness ?? 0.04;
  }
  if (o.alpha !== undefined && o.alpha < 1) {
    m.transparency_mode = TransparencyMode.Transparent;
  }
  return m;
}

function placeLight(light: PointLight | SpotLight | RectAreaLight, pos: Triple, quat?: readonly [number, number, number, number]) {
  light.localTransform.position.set(pos[0], pos[1], pos[2]);
  if (quat) light.localTransform.quaternion.set(quat[0], quat[1], quat[2], quat[3]);
  light.updateMatrices();
  return light;
}

export function createM0CalibrationScene() {
  const scene = new Scene();
  const sphere = sphereGeometry();
  const checkerTex = makeCheckerTexture("M0 checker albedo", 512, 8);
  const neutralEnv = makeConstantEnvTexture(0x2d1f); // ~0.08 linear
  const furnaceEnv = makeConstantEnvTexture(0x3c00); // exact 1.0 linear
  let meshCount = 0;
  const bounds = { min: [-5.4, -0.2, -5.4] as [number, number, number], max: [23.0, 4.6, 5.4] as [number, number, number] };

  const box = (name: string, size: Triple, center: Triple, mat: StandardMaterial, yawDeg = 0, castShadow = true): Mesh => {
    const mesh = Mesh.from(boxGeometry(name, size[0], size[1], size[2]), mat);
    mesh.name = name;
    mesh.position.set(center[0], center[1], center[2]);
    if (yawDeg) {
      const h = (yawDeg * Math.PI) / 360;
      mesh.localTransform.quaternion.set(0, Math.sin(h), 0, Math.cos(h));
    }
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    mesh.updateMatrices();
    scene.add(mesh);
    meshCount++;
    return mesh;
  };
  const ball = (name: string, radius: number, center: Triple, mat: StandardMaterial, castShadow = true): Mesh => {
    const mesh = Mesh.from(sphere, mat);
    mesh.name = name;
    mesh.position.set(center[0], center[1], center[2]);
    mesh.localTransform.scale.set(radius, radius, radius);
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    mesh.updateMatrices();
    scene.add(mesh);
    meshCount++;
    return mesh;
  };

  // Materials
  const whitePlaster = makeMat("M0 white plaster", [0.78, 0.77, 0.75], 0.9);
  const redWall = makeMat("M0 red wall", [0.65, 0.08, 0.06], 0.88);
  const greenWall = makeMat("M0 green wall", [0.08, 0.50, 0.12], 0.88);
  const floorMat = makeMat("M0 floor slate", [0.46, 0.47, 0.49], 0.32, 0.0);
  const checkerMat = makeMat("M0 checker backdrop", [1, 1, 1], 0.45, 0, { albedo: checkerTex, uvScale: [0.5, 0.5] });
  const chrome = makeMat("M0 chrome", [0.95, 0.94, 0.92], 0.04, 1.0);
  const gold = makeMat("M0 gold", [1.0, 0.77, 0.34], 0.25, 1.0);
  const clearcoatRed = makeMat("M0 clearcoat red", [0.55, 0.03, 0.03], 0.42, 0.35, { clearcoat: 1.0, clearcoatRoughness: 0.04 });
  const movingBoxMat = makeMat("M0 moving cobalt", [0.10, 0.22, 0.72], 0.62, 0.0);
  const hdrBeaconMat = makeMat("M0 HDR >100 beacon", [0.08, 0.08, 0.08], 0.6, 0, { emissive: [120, 100, 80] });
  const alphaGlass = makeMat("M0 alpha glass", [0.74, 0.88, 0.92], 0.05, 0.0, { alpha: 0.35 });

  // ---------------- Room shell (x -5..5, y 0..4.2, z -5..5)
  box("M0 floor", [10.4, 0.2, 10.4], [0, -0.1, 0], floorMat);
  box("M0 ceiling", [10.4, 0.25, 10.4], [0, 4.325, 0], whitePlaster);
  box("M0 west wall (red)", [0.25, 4.2, 10.4], [-5.125, 2.1, 0], redWall);
  box("M0 east wall (green)", [0.25, 4.2, 10.4], [5.125, 2.1, 0], greenWall);
  box("M0 south wall", [10.4, 4.2, 0.25], [0, 2.1, 5.125], whitePlaster);
  // North wall with high aperture (x -2.2..2.2, y 2.2..3.8) for solar/sky ingress.
  box("M0 north low", [10.4, 2.2, 0.25], [0, 1.1, -5.125], whitePlaster);
  box("M0 north high", [10.4, 0.4, 0.25], [0, 4.0, -5.125], whitePlaster);
  box("M0 north west pier", [2.9, 1.6, 0.25], [-3.65, 3.0, -5.125], whitePlaster);
  box("M0 north east pier", [2.9, 1.6, 0.25], [3.65, 3.0, -5.125], whitePlaster);

  // ---------------- Calibration bay props + Checkerboard + Glass G-6 partition + HDR >100 beacon
  const calRoughnesses = [0.1, 0.5, 0.95] as const;
  calRoughnesses.forEach((r, idx) => {
    box(`M0 dielectric patch r=${r}`, [0.8, 0.03, 1.1], [-1.2 + idx * 1.1, 0.015, -3.2], makeMat(`M0 cal dielectric r=${r}`, [0.8, 0.8, 0.8], r, 0));
    box(`M0 metal patch r=${r}`, [0.8, 0.03, 1.1], [-1.2 + idx * 1.1, 0.015, -1.9], makeMat(`M0 cal metal r=${r}`, [0.92, 0.92, 0.92], r, 1));
  });
  ball("M0 chrome sphere", 0.48, [0.4, 0.48, -0.9], chrome);
  ball("M0 clearcoat sphere", 0.50, [1.8, 0.50, -0.6], clearcoatRed);
  ball("M0 gold sphere", 0.42, [3.1, 0.42, -0.9], gold);
  ball("M0 matte sphere", 0.42, [-2.7, 0.42, -2.5], whitePlaster);

  // High-contrast checkerboard backdrop behind the alpha glass partition (exercises G-6 post_translucency_hdr)
  box("M0 checker backdrop panel", [3.2, 2.6, 0.08], [3.2, 1.35, -1.5], checkerMat, -18);
  box("M0 alpha glass", [2.6, 2.2, 0.03], [1.9, 1.15, 2.0], alphaGlass, -22, false);

  // HDR >100 linear emissive beacon on north wall (visible in calibration & dynamic poses)
  box("M0 HDR >100 beacon", [0.34, 0.34, 0.04], [3.1, 1.55, -4.96], hdrBeaconMat, 0, false);

  // Dynamic rigid-body monolith (parked at x = -1.6 when movingBox == false)
  const movingBoxMesh = box("M0 moving box", [0.95, 1.55, 0.95], [-1.6, 0.775, -0.25], movingBoxMat);

  // ---------------- White Furnace 13-sphere rack (isolated at x = 20, zero occluders)
  const furnaceR = [0.05, 0.2, 0.4, 0.65, 0.9] as const;
  furnaceR.forEach((r, i) => {
    const x = 20.0 + (i - 2) * 1.05;
    ball(`Furnace dielectric r=${r}`, 0.36, [x, 2.35, 0], makeMat(`Furnace dielectric r=${r}`, [1, 1, 1], r, 0), false);
    ball(`Furnace metal r=${r}`, 0.36, [x, 1.45, 0], makeMat(`Furnace metal r=${r}`, [1, 1, 1], r, 1), false);
  });
  const coatR = [0.05, 0.25, 0.6] as const;
  coatR.forEach((r, i) => {
    const x = 20.0 + (i - 1) * 1.25;
    ball(`Furnace clearcoat r=${r}`, 0.36, [x, 0.55, 0], makeMat(`Furnace clearcoat r=${r}`, [1, 1, 1], 0.5, 0, { clearcoat: 1.0, clearcoatRoughness: r }), false);
  });

  // ---------------- Analytical local lights (point + spot + rect)
  const orbitPoint = new PointLight();
  orbitPoint.name = "M0 orbit point";
  orbitPoint.color.set(1.0, 0.78, 0.52, 1);
  orbitPoint.intensity = 32;
  orbitPoint.distance = 200;
  orbitPoint.radius = 0.06;
  scene.add(placeLight(orbitPoint, [2.0, 2.3, -0.5]));

  const calSpot = new SpotLight();
  calSpot.name = "M0 calibration spot";
  calSpot.color.set(1.0, 0.96, 0.90, 1);
  calSpot.intensity = 65;
  calSpot.distance = 200;
  calSpot.angle = (30 * Math.PI) / 180;
  calSpot.penumbra = 0.35;
  calSpot.radius = 0.05;
  const s45 = Math.SQRT1_2;
  scene.add(placeLight(calSpot, [-2.2, 3.6, -1.2], [s45, 0, 0, s45])); // local +Z -> world -Y

  const calRect = new RectAreaLight();
  calRect.name = "M0 calibration rect";
  calRect.color.set(0.92, 0.96, 1.0, 1);
  calRect.width = 1.4;
  calRect.height = 0.8;
  calRect.intensity = 85;
  calRect.distance = 200;
  calRect.areaRole = "direct";
  scene.add(placeLight(calRect, [4.92, 2.1, -2.2], [0, -s45, 0, s45])); // local +Z -> world -X

  // ---------------- Sun & environment controls
  let sunDir: [number, number, number] = [0, 1, 0];
  let activePreset: "physical" | "authored" | "furnace" = "physical";

  function setSun(elevationDeg: number, azimuthDeg: number, intensity: number = M0_DEFAULT_SUN.intensity): void {
    const e = (elevationDeg * Math.PI) / 180;
    const a = (azimuthDeg * Math.PI) / 180;
    sunDir = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
    if (activePreset === "furnace") {
      scene.physical_environment.setSolarEnabled(false);
      return;
    }
    scene.physical_environment.setSolarEnabled(intensity > 0.001);
    if (activePreset === "authored") {
      scene.physical_environment.setSun(sunDir, [intensity * 2.2, intensity * 2.15, intensity * 2.05]);
    } else {
      scene.physical_environment.setSun(sunDir, [1.474 * intensity, 1.8504 * intensity, 1.91198 * intensity]);
    }
  }

  function setLightPreset(preset: string): void {
    if (preset === "furnace") {
      activePreset = "furnace";
      scene.lights.environment = furnaceEnv;
      scene.physical_environment.setSource("authored");
      scene.physical_environment.setSolarEnabled(false);
      orbitPoint.intensity = 0;
      calSpot.intensity = 0;
      calRect.intensity = 0;
      hdrBeaconMat.emissive_factor.set(0, 0, 0);
      return;
    }
    orbitPoint.intensity = 32;
    calSpot.intensity = 65;
    calRect.intensity = 85;
    hdrBeaconMat.emissive_factor.set(120, 100, 80);
    if (preset === "authored") {
      activePreset = "authored";
      scene.lights.environment = neutralEnv;
      scene.physical_environment.setSource("authored");
      setSun(M0_DEFAULT_SUN.elevationDeg, M0_DEFAULT_SUN.azimuthDeg, 1.6);
    } else {
      activePreset = "physical";
      scene.lights.environment = neutralEnv;
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSkyIblScale(1);
      setSun(M0_DEFAULT_SUN.elevationDeg, M0_DEFAULT_SUN.azimuthDeg, M0_DEFAULT_SUN.intensity);
    }
  }

  function updateDynamic(motionSeconds: number, state: M0DynamicState): void {
    // Rigid body: parked cleanly at x = -1.6, yaw = 0 when movingBox == false; smooth 60 FPS motion when true.
    const bx = state.movingBox ? -1.6 + Math.sin(motionSeconds * 2.2) * 1.4 : -1.6;
    const bz = state.movingBox ? -0.25 + (1 - Math.cos(motionSeconds * 1.8)) * 0.55 : -0.25;
    const yaw = state.movingBox ? Math.sin(motionSeconds * 1.5) * 0.35 : 0;
    movingBoxMesh.position.set(bx, 0.775, bz);
    movingBoxMesh.localTransform.quaternion.set(0, Math.sin(yaw * 0.5), 0, Math.cos(yaw * 0.5));
    movingBoxMesh.updateMatrices();

    // Orbiting local point light: parked at (2.0, 2.3, -0.5) = t=0 on the orbit, so motion starts without a jump.
    const lx = state.alcoveLightOrbit ? 0.2 + Math.cos(motionSeconds * 2.6) * 1.8 : 2.0;
    const lz = state.alcoveLightOrbit ? -0.5 + Math.sin(motionSeconds * 2.6) * 1.4 : -0.5;
    orbitPoint.localTransform.position.set(lx, 2.3, lz);
    orbitPoint.updateMatrices();
  }

  setLightPreset("physical");

  return {
    scene,
    meshCount,
    bounds,
    textures: { checkerTex },
    getSunDir: () => sunDir,
    setSun,
    setLightPreset,
    updateDynamic
  };
}

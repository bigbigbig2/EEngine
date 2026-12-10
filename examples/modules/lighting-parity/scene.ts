/**
 * Lighting parity range: one coherent interior built so every light-transport phenomenon an observer uses to
 * judge "does this look like the path tracer" appears at least once, with materials and lights the T1 exporter
 * maps one-to-one into Cycles (textures, clearcoat, alpha-blend glass, point / spot / rect lights, physical sky).
 *
 *   Hall (x -6..6, z -5..5, h 5): sun through three high north windows (window patches, near / far penumbra),
 *     red / green / brick walls (color bleeding), wood (clearcoat) + polished marble floor, metal roughness
 *     ramp, chrome / gold / clearcoat-paint / rough dielectric / textured spheres, thin-legged table and floor
 *     boxes (contact shadows), an alpha-blend glass pane, and a ceiling atrium for sky light.
 *   Corridor (x 6..14, z -1.5..1.5, h 3.2): no direct sun; two colored point lights, a spot (soft pool), a rect
 *     light box on the end wall and an emissive sign; lit otherwise only by multi-bounce light from the hall.
 */
import { Mesh, PointLight, RectAreaLight, Scene, SpotLight, StandardMaterial, TransparencyMode } from "../../../engine/src/index.ts";
import type { Texture } from "../../../engine/src/index.ts";
import { Attribute } from "../../../engine/src/geometry/Attribute.ts";
import { Geometry } from "../../../engine/src/geometry/Geometry.ts";
import { GeometryAttribute } from "../../../engine/src/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "../../../engine/src/geometry/GeometryBuilder.ts";
import { createParityTextures, type ParityTextures } from "./textures.ts";

type Triple = readonly [number, number, number];

export interface ParityPose {
  readonly label: string;
  readonly position: Triple;
  readonly target: Triple;
}

export type ParityViewId = "hall" | "floor" | "shafts" | "corridor" | "atrium" | "glass";

export const PARITY_VIEWS: Readonly<Record<ParityViewId, ParityPose>> = Object.freeze({
  hall: { label: "1. 主厅全景", position: [-5.2, 1.75, 4.4], target: [2.0, 1.0, -2.0] },
  floor: { label: "2. 低机位地面反射", position: [0.4, 0.42, 4.5], target: [-1.6, 0.35, -1.4] },
  shafts: { label: "3. 高窗光斑与半影", position: [4.6, 3.3, 3.9], target: [-1.0, 0.2, -1.2] },
  corridor: { label: "4. 走廊局部光与多次弹射", position: [6.6, 1.6, 0.95], target: [13.2, 1.3, -0.35] },
  atrium: { label: "5. 天井天光与砖墙", position: [-2.2, 1.6, -3.6], target: [0.6, 2.4, 4.6] },
  glass: { label: "6. 玻璃隔断与清漆球", position: [2.4, 1.45, 4.3], target: [5.4, 0.9, 1.6] }
});

export const PARITY_SUN = Object.freeze({ elevationDeg: 35, azimuthDeg: 165, intensity: 2.5 });

// ------------------------------------------------------------------------------------------- geometry

/** Box with metric UVs per face (1 uv unit = 1 m), so tiling is set by material uv_scale. */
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
  return new Geometry(builder.toSourceGeometry({ sourceId: `lighting-parity-box-${name}` }));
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
  builder.name = "Parity sphere";
  builder.index = Attribute.from(new Uint32Array(I), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(P), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(N), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(UV), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: "lighting-parity-sphere" }));
}

// ------------------------------------------------------------------------------------------- materials

interface MatOptions {
  albedo?: Texture;
  normal?: Texture;
  orm?: Texture;
  emissiveMap?: Texture;
  emissive?: Triple;
  uvScale?: readonly [number, number];
  uvOffset?: readonly [number, number];
  normalScale?: number;
  clearcoat?: number;
  clearcoatRoughness?: number;
  alpha?: number;
}

function material(name: string, color: Triple, roughness: number, metallic = 0, o: MatOptions = {}): StandardMaterial {
  const m = new StandardMaterial();
  m.name = name;
  m.diffuse_color.set(color[0], color[1], color[2], o.alpha ?? 1);
  m.roughness_factor = roughness;
  m.metallic_factor = metallic;
  const scale: [number, number] = [o.uvScale?.[0] ?? 1, o.uvScale?.[1] ?? 1];
  const offset: [number, number] = [o.uvOffset?.[0] ?? 0, o.uvOffset?.[1] ?? 0];
  const slot = (tex: Texture | undefined, key: "base_color" | "normal" | "orm" | "emissive") => {
    if (!tex) return;
    m[`${key}_uv_scale`] = [...scale];
    m[`${key}_uv_offset`] = [...offset];
  };
  if (o.albedo) { m.texture_albedo = o.albedo; slot(o.albedo, "base_color"); }
  if (o.normal) { m.texture_normal = o.normal; slot(o.normal, "normal"); m.normal_scale = o.normalScale ?? 1; }
  if (o.orm) { m.texture_orm = o.orm; slot(o.orm, "orm"); }
  if (o.emissiveMap) { m.texture_emissive = o.emissiveMap; slot(o.emissiveMap, "emissive"); }
  if (o.emissive) m.emissive_factor.set(o.emissive[0], o.emissive[1], o.emissive[2]);
  if (o.clearcoat) {
    m.clearcoat_factor = o.clearcoat;
    m.clearcoat_roughness_factor = o.clearcoatRoughness ?? 0.05;
  }
  if (o.alpha !== undefined && o.alpha < 1) m.transparency_mode = TransparencyMode.Transparent;
  return m;
}

function lightAt(light: PointLight | SpotLight | RectAreaLight, position: Triple, quaternion?: readonly [number, number, number, number]) {
  light.localTransform.position.set(position[0], position[1], position[2]);
  if (quaternion) light.localTransform.quaternion.set(quaternion[0], quaternion[1], quaternion[2], quaternion[3]);
  light.updateMatrices();
  return light;
}

// ------------------------------------------------------------------------------------------- scene

export function createLightingParityScene() {
  const scene = new Scene();
  const tex: ParityTextures = createParityTextures();
  const sphere = sphereGeometry();
  let meshCount = 0;
  const bounds = { min: [-6.3, -0.2, -5.3] as [number, number, number], max: [14.3, 5.3, 5.3] as [number, number, number] };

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
  const ball = (name: string, radius: number, center: Triple, mat: StandardMaterial): Mesh => {
    const mesh = Mesh.from(sphere, mat);
    mesh.name = name;
    mesh.position.set(center[0], center[1], center[2]);
    mesh.localTransform.scale.set(radius, radius, radius);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.updateMatrices();
    scene.add(mesh);
    meshCount++;
    return mesh;
  };

  // Materials
  const whitePlaster = material("White plaster", [0.78, 0.77, 0.74], 0.9);
  const redPlaster = material("Red plaster", [0.62, 0.07, 0.05], 0.88);
  const greenPlaster = material("Green plaster", [0.08, 0.46, 0.12], 0.88);
  const greyPlaster = material("Grey plaster", [0.55, 0.55, 0.53], 0.9);
  const brick = material("Brick", [1, 1, 1], 1, 0, { albedo: tex.brickAlbedo, normal: tex.brickNormal, orm: tex.brickOrm, uvScale: [1, 1] });
  const wood = material("Wood floor (clearcoat)", [1, 1, 1], 1, 0, { albedo: tex.woodAlbedo, normal: tex.woodNormal, orm: tex.woodOrm, uvScale: [0.8, 0.8], clearcoat: 0.5, clearcoatRoughness: 0.1 });
  const marble = material("Polished marble", [1, 1, 1], 1, 0, { albedo: tex.tileAlbedo, normal: tex.tileNormal, orm: tex.tileOrm, uvScale: [0.6, 0.6] });
  const corridorTile = material("Corridor tile", [1, 1, 1], 1, 0, { albedo: tex.tileAlbedo, normal: tex.tileNormal, orm: tex.tileOrm, uvScale: [1.4, 1.4] });
  const chrome = material("Chrome", [0.95, 0.94, 0.92], 0.04, 1);
  const gold = material("Brushed gold", [1.0, 0.77, 0.34], 0.32, 1);
  const carPaint = material("Clearcoat car paint", [0.55, 0.03, 0.03], 0.42, 0.55, { clearcoat: 1, clearcoatRoughness: 0.03 });
  const roughWhite = material("Rough dielectric", [0.8, 0.79, 0.76], 0.55, 0);
  const checker = material("Checker sphere", [1, 1, 1], 0.35, 0, { albedo: tex.checkerAlbedo });
  const darkWood = material("Dark wood", [0.18, 0.1, 0.06], 0.5);
  const blueBox = material("Blue box", [0.08, 0.16, 0.55], 0.7);
  const glass = material("Glass pane (alpha)", [0.7, 0.82, 0.86], 0.04, 0, { alpha: 0.22 });
  const sign = material("Emissive sign", [0.05, 0.05, 0.05], 0.6, 0, { emissiveMap: tex.signEmissive, emissive: [6, 6, 6], uvScale: [1 / 1.2, 1 / 0.3], uvOffset: [0.5, 0.5] });
  const lightBox = material("Light box frame", [0.1, 0.1, 0.1], 0.6);

  // ---------------- hall shell
  box("Hall floor wood", [6, 0.2, 10], [-3, -0.1, 0], wood);
  box("Hall floor marble", [6, 0.2, 10], [3, -0.1, 0], marble);
  box("Hall west wall", [0.3, 5, 10.6], [-6.15, 2.5, 0], redPlaster);
  box("Hall south wall (brick)", [12.6, 5, 0.3], [0, 2.5, 5.15], brick);
  // East wall with a doorway into the corridor (z -1.2..1.2, y 0..2.8).
  box("Hall east wall north", [0.3, 5, 3.95], [6.15, 2.5, -3.175], greenPlaster);
  box("Hall east wall south", [0.3, 5, 3.95], [6.15, 2.5, 3.175], greenPlaster);
  box("Hall east lintel", [0.3, 2.2, 2.4], [6.15, 3.9, 0], greenPlaster);
  // North wall with three high windows (x -4..-2.4, -0.8..0.8, 2.4..4; y 2.8..4.4).
  box("Hall north wall low", [12.6, 2.8, 0.3], [0, 1.4, -5.15], whitePlaster);
  box("Hall north wall high", [12.6, 0.6, 0.3], [0, 4.7, -5.15], whitePlaster);
  for (const [x0, x1] of [[-6.3, -4], [-2.4, -0.8], [0.8, 2.4], [4, 6.3]] as const) {
    box(`Hall north pier ${x0}`, [x1 - x0, 1.6, 0.3], [(x0 + x1) / 2, 3.6, -5.15], whitePlaster);
  }
  // Ceiling with an atrium opening (x -1.5..1.5, z 1.5..4.0).
  box("Ceiling north", [12.6, 0.3, 6.8], [0, 5.15, -1.9], whitePlaster);
  box("Ceiling south strip", [12.6, 0.3, 1.3], [0, 5.15, 4.65], whitePlaster);
  box("Ceiling atrium west", [4.8, 0.3, 2.5], [-3.9, 5.15, 2.75], whitePlaster);
  box("Ceiling atrium east", [4.8, 0.3, 2.5], [3.9, 5.15, 2.75], whitePlaster);

  // ---------------- hall content
  const ramp = [0.05, 0.15, 0.3, 0.5, 0.8];
  ramp.forEach((r, i) => box(`Metal ramp r=${r}`, [0.75, 0.02, 1.4], [1.2 + i * 0.85, 0.01, 3.6], material(`Metal ramp r=${r}`, [0.91, 0.92, 0.92], r, 1)));
  ball("Chrome sphere", 0.5, [-3.0, 0.5, 0.6], chrome);
  ball("Gold sphere", 0.45, [-1.5, 0.45, 1.9], gold);
  ball("Clearcoat paint sphere", 0.55, [2.1, 0.55, 0.9], carPaint);
  ball("Rough dielectric sphere", 0.45, [3.7, 0.45, -1.3], roughWhite);
  ball("Checker sphere", 0.5, [-4.1, 0.5, -2.6], checker);
  // Thin-legged table + small objects (contact shadows, thin occluders).
  box("Table top", [1.6, 0.06, 0.9], [-4.3, 0.75, 1.4], darkWood);
  for (const [dx, dz] of [[-0.74, -0.39], [0.74, -0.39], [-0.74, 0.39], [0.74, 0.39]] as const) {
    box(`Table leg ${dx},${dz}`, [0.04, 0.72, 0.04], [-4.3 + dx, 0.36, 1.4 + dz], darkWood);
  }
  ball("Table cup sphere", 0.09, [-4.6, 0.87, 1.3], chrome);
  box("Floor box white", [0.8, 0.8, 0.8], [-4.7, 0.4, 3.6], whitePlaster, 12);
  box("Floor box blue", [0.6, 1.2, 0.6], [4.7, 0.6, -3.7], blueBox, 20);
  box("Glass pane", [0.03, 2.2, 2.4], [5.3, 1.1, 2.6], glass, 0, false);

  // ---------------- corridor shell (x 6..14, z -1.5..1.5, h 3.2)
  // Walls and ceiling start at x = 6.15, i.e. inside the hall's east wall (x 6.0..6.3): their west end faces
  // are buried in the wall volume. Starting them at x = 6.0 made those faces coplanar with the wall's hall-side
  // face and z-fight (2026-12-10 parity baseline P1-5, "doorway tearing"). The floor keeps x = 6.0 so the
  // doorway threshold stays closed; its top face is not coplanar with any visible face.
  box("Corridor floor", [8.3, 0.2, 3.6], [10.15, -0.1, 0], corridorTile);
  box("Corridor north wall", [8.15, 3.2, 0.3], [10.225, 1.6, -1.65], greyPlaster);
  box("Corridor south wall", [8.15, 3.2, 0.3], [10.225, 1.6, 1.65], brick);
  box("Corridor ceiling", [8.15, 0.3, 3.6], [10.225, 3.35, 0], whitePlaster);
  box("Corridor end wall", [0.3, 3.5, 3.6], [14.15, 1.6, 0], greyPlaster);
  box("Corridor sign", [1.2, 0.3, 0.02], [9.5, 2.3, -1.49], sign, 0, false);
  box("Light box frame", [0.04, 1.0, 1.7], [13.99, 1.8, 0], lightBox, 0, false);
  ball("Corridor chrome sphere", 0.35, [11.6, 0.35, -0.6], chrome);
  box("Corridor pedestal", [0.5, 0.9, 0.5], [9.0, 0.45, 0.7], roughWhite);

  // ---------------- lights
  const warm = new PointLight();
  warm.name = "Corridor warm point";
  warm.color.set(1.0, 0.68, 0.36, 1);
  warm.intensity = 9;
  warm.distance = 200;
  warm.radius = 0.06;
  scene.add(lightAt(warm, [8.0, 2.65, -0.9]));
  const cyan = new PointLight();
  cyan.name = "Corridor cyan point";
  cyan.color.set(0.35, 0.85, 1.0, 1);
  cyan.intensity = 7;
  cyan.distance = 200;
  cyan.radius = 0.06;
  scene.add(lightAt(cyan, [12.2, 2.65, 0.9]));
  const spot = new SpotLight();
  spot.name = "Corridor spot";
  spot.color.set(1.0, 0.95, 0.88, 1);
  spot.intensity = 70;
  spot.distance = 200;
  spot.angle = (28 * Math.PI) / 180;
  spot.penumbra = 0.35;
  spot.radius = 0.04;
  const s45 = Math.SQRT1_2;
  scene.add(lightAt(spot, [10.2, 3.15, 0.0], [s45, 0, 0, s45])); // local +Z -> world -Y
  const rect = new RectAreaLight();
  rect.name = "Corridor light box";
  rect.color.set(0.95, 0.97, 1.0, 1);
  rect.width = 1.6;
  rect.height = 0.9;
  rect.intensity = 140;
  rect.distance = 200;
  rect.areaRole = "direct";
  scene.add(lightAt(rect, [13.96, 1.8, 0.0], [0, -s45, 0, s45])); // local +Z -> world -X

  // ---------------- sun + physical sky
  const e = (PARITY_SUN.elevationDeg * Math.PI) / 180, a = (PARITY_SUN.azimuthDeg * Math.PI) / 180;
  const sunDir: [number, number, number] = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
  const env = scene.physical_environment;
  env.setSource("physical");
  env.setSolarEnabled(true);
  const I = PARITY_SUN.intensity;
  env.setSun(sunDir, [1.474 * I, 1.8504 * I, 1.91198 * I]);
  env.setSkyIblScale(1);

  return { scene, meshCount, bounds, sunDir, textures: tex };
}

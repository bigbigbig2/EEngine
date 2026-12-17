/**
 * M2 Dedicated Proving Ground (`docs/modules/M2-direct-lighting-shadows.md`).
 *
 * Strictly isolates direct lighting & shadows (GI / SSSR / AO / Fog off by default):
 *   1. `sun-contact`        (x=0,   z=0)   : sun penumbra, louver blinds, slender table legs, 0-25 cm grass/contact
 *                                            occluders, 2 cm thin wall light-leak test, high-speed moving caster.
 *   2. `area-lights`        (x=28,  z=0)   : multi-size single & two-sided RectAreaLights (large overhead, narrow
 *                                            strip, two-sided lightbox, unshadowed fill) over roughness 0.02..0.90 +
 *                                            clearcoat spheres & soft shadow blockers (MegaLightsV2).
 *   3. `local-vsm-seam`     (x=-28, z=0)   : 8 shadowed local lights (4 point + 4 spot), hero point light placed so
 *                                            its 90-degree cubemap face seam crosses a flat test wall cleanly
 *                                            (`seamDiffPct <= 0.01%`), plus 8-light orbit & pulse dynamics.
 *   4. `glass-transmission` (x=0,   z=-26) : 3 colored transparent glass panels (ruby, emerald, cobalt) casting
 *                                            Beer-Lambert RGB tinted shadows + fog-off forward OIT panel partially
 *                                            occluded by an opaque wall to test SharedShadowVolume consumption.
 *   5. `stress-64`          (x=64,  z=0)   : 64 highly overlapping local lights (point/spot/rect mix) + 2 cm thin
 *                                            wall backlight leak guard (MegaLightsV2 Roofline <= 1.10 ms).
 *   6. `dynamic-all`        (x=-28, z=-26) : 60 FPS combined dynamic bay: sweeping sun elevation, 8 orbiting/pulsing
 *                                            point/spot lights, 4 moving RectAreaLights, fast rod & blocker box.
 */
import {
  DrawSide,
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

type Triple = readonly [number, number, number];

export interface M2ViewPose {
  readonly label: string;
  readonly position: Triple;
  readonly target: Triple;
  readonly defaultPreset: M2LightPreset;
}

export type M2ViewId =
  | "sun-contact"
  | "area-lights"
  | "local-vsm-seam"
  | "glass-transmission"
  | "stress-64"
  | "dynamic-all"
  | "white-local-soft"
  | "white-mega-soft"
  | "white-sun-slanted";

export type M2LightPreset =
  | "sun-only"
  | "area-lights"
  | "local-vsm-8"
  | "stress-64"
  | "dynamic-all"
  | "white-local-soft"
  | "white-mega-soft"
  | "white-sun-slanted";

export const M2_VIEWS: Readonly<Record<M2ViewId, M2ViewPose>> = Object.freeze({
  "sun-contact": {
    label: "1. 太阳半影 · 0-25cm 接触阴影 · 2cm 薄墙",
    position: [0.4, 2.55, 6.2],
    target: [0.2, 0.72, -0.4],
    defaultPreset: "sun-only"
  },
  "area-lights": {
    label: "2. 多尺寸单/双面 RectAreaLight（MegaLightsV2）",
    position: [28.0, 2.25, 6.2],
    target: [28.0, 1.15, -0.6],
    defaultPreset: "area-lights"
  },
  "local-vsm-seam": {
    label: "3. Local VSM 90° 面缝 · 8 盏动态点/聚光",
    position: [-28.0, 2.25, 5.6],
    target: [-28.0, 1.35, -1.6],
    defaultPreset: "local-vsm-8"
  },
  "glass-transmission": {
    label: "4. 有色玻璃透射阴影 · 关雾 SharedShadowVolume",
    position: [0.0, 2.35, -20.2],
    target: [0.0, 0.85, -26.8],
    defaultPreset: "sun-only"
  },
  "stress-64": {
    label: "5. 64 盏高重叠局部光 + 2cm 薄墙防漏光",
    position: [64.0, 2.8, 7.6],
    target: [64.0, 1.35, -1.5],
    defaultPreset: "stress-64"
  },
  "dynamic-all": {
    label: "6. 60 FPS 综合动态（动太阳 + 8 动灯 + 4 面光 + 动遮挡体）",
    position: [-28.0, 2.65, -19.8],
    target: [-28.0, 1.05, -26.5],
    defaultPreset: "dynamic-all"
  },
  "white-local-soft": {
    label: "7. 纯白平面大半径软影照妖镜（Local VSM r=0.14..0.25m）",
    position: [-64.0, 1.95, 3.6],
    target: [-64.0, 1.35, -3.8],
    defaultPreset: "white-local-soft"
  },
  "white-mega-soft": {
    label: "8. 纯白平面大半径软影照妖镜（MegaLightsV2 面光+超配额局光）",
    position: [-64.0, 1.95, 3.6],
    target: [-64.0, 1.35, -3.8],
    defaultPreset: "white-mega-soft"
  },
  "white-sun-slanted": {
    label: "9. 纯白墙动态太阳光斑斜边 + 高速遮挡体照妖镜",
    position: [-64.0, 1.85, -22.2],
    target: [-64.0, 1.25, -29.8],
    defaultPreset: "white-sun-slanted"
  }
});

export interface M2DynamicState {
  shutterAuto: boolean;
  movingBox: boolean;
  alcoveLightOrbit: boolean;
  specularRibbonSweep: boolean;
}

export const M2_DEFAULT_SUN = Object.freeze({ elevationDeg: 32, azimuthDeg: 42, intensity: 2.6 });

// ------------------------------------------------------------------------------------------- helpers

function makeConstantEnvTexture(halfValue: number): Texture {
  const sampler = Sampler2D.uint16(4, 16, 16);
  sampler.data.fill(halfValue);
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 2;
  return Texture.from(image);
}

/** Sets `node.localTransform.quaternion` so local +Z aligns with `forwardDir` and local +X stays horizontal. */
function orientForward(
  node: { localTransform: { quaternion: { set(x: number, y: number, z: number, w: number): void } } },
  forwardDir: Triple,
  upHint: Triple = [0, 1, 0]
): void {
  const flen = Math.hypot(forwardDir[0], forwardDir[1], forwardDir[2]) || 1;
  const fx = forwardDir[0] / flen;
  const fy = forwardDir[1] / flen;
  const fz = forwardDir[2] / flen;
  let ux0 = upHint[0];
  let uy0 = upHint[1];
  let uz0 = upHint[2];
  if (Math.abs(fx * ux0 + fy * uy0 + fz * uz0) > 0.99) {
    ux0 = 0;
    uy0 = 0;
    uz0 = 1;
  }
  // r = normalize(upHint x f)
  let rx = uy0 * fz - uz0 * fy;
  let ry = uz0 * fx - ux0 * fz;
  let rz = ux0 * fy - uy0 * fx;
  const rlen = Math.hypot(rx, ry, rz) || 1;
  rx /= rlen;
  ry /= rlen;
  rz /= rlen;
  // u = f x r
  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;

  // Rotation matrix columns: [r, u, f]
  const m00 = rx, m01 = ux, m02 = fx;
  const m10 = ry, m11 = uy, m12 = fy;
  const m20 = rz, m21 = uz, m22 = fz;
  const tr = m00 + m11 + m22;
  let qx: number, qy: number, qz: number, qw: number;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1.0) * 2;
    qw = 0.25 * s;
    qx = (m21 - m12) / s;
    qy = (m02 - m20) / s;
    qz = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2;
    qw = (m21 - m12) / s;
    qx = 0.25 * s;
    qy = (m01 + m10) / s;
    qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2;
    qw = (m02 - m20) / s;
    qx = (m01 + m10) / s;
    qy = 0.25 * s;
    qz = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2;
    qw = (m10 - m01) / s;
    qx = (m02 + m20) / s;
    qy = (m12 + m21) / s;
    qz = 0.25 * s;
  }
  const qlen = Math.hypot(qx, qy, qz, qw) || 1;
  node.localTransform.quaternion.set(qx / qlen, qy / qlen, qz / qlen, qw / qlen);
}

// ------------------------------------------------------------------------------------------- geometry builders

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
  return new Geometry(builder.toSourceGeometry({ sourceId: `m2:${name}` }));
}

function sphereGeometry(name: string, radius: number, segU = 36, segV = 24): Geometry {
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
      I.push(a, b, c, b, d, c);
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
  return new Geometry(builder.toSourceGeometry({ sourceId: `m2:${name}` }));
}

function cylinderGeometry(name: string, radius: number, height: number, segs = 20): Geometry {
  const P: number[] = [];
  const N: number[] = [];
  const UV: number[] = [];
  const I: number[] = [];
  const hh = height * 0.5;
  // Side surface
  for (let y = 0; y <= 1; y++) {
    const py = y === 0 ? -hh : hh;
    for (let s = 0; s <= segs; s++) {
      const a = (s / segs) * Math.PI * 2;
      const nx = Math.cos(a);
      const nz = Math.sin(a);
      P.push(nx * radius, py, nz * radius);
      N.push(nx, 0, nz);
      UV.push(s / segs, y);
    }
  }
  const row = segs + 1;
  for (let s = 0; s < segs; s++) {
    const a = s;
    const b = s + 1;
    const c = row + s;
    const d = row + s + 1;
    I.push(a, c, b, b, c, d);
  }
  // Caps
  for (const top of [true, false]) {
    const ny = top ? 1 : -1;
    const py = top ? hh : -hh;
    const centerIdx = P.length / 3;
    P.push(0, py, 0);
    N.push(0, ny, 0);
    UV.push(0.5, 0.5);
    const start = P.length / 3;
    for (let s = 0; s <= segs; s++) {
      const a = (s / segs) * Math.PI * 2;
      const cx = Math.cos(a);
      const cz = Math.sin(a);
      P.push(cx * radius, py, cz * radius);
      N.push(0, ny, 0);
      UV.push(cx * 0.5 + 0.5, cz * 0.5 + 0.5);
    }
    for (let s = 0; s < segs; s++) {
      if (top) {
        I.push(centerIdx, start + s + 1, start + s);
      } else {
        I.push(centerIdx, start + s, start + s + 1);
      }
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
  return new Geometry(builder.toSourceGeometry({ sourceId: `m2:${name}` }));
}

interface MatSpec {
  readonly color: Triple;
  readonly roughness: number;
  readonly metallic?: number;
  readonly clearcoat?: number;
  readonly clearcoatRoughness?: number;
  readonly alpha?: number;
  readonly blend?: boolean;
  readonly oit?: boolean;
  readonly transmission?: number;
  readonly doubleSided?: boolean;
  readonly ior?: number;
  readonly attenuationColor?: Triple;
  readonly attenuationDistance?: number;
  readonly thickness?: number;
}

function makeMat(name: string, spec: MatSpec): StandardMaterial {
  const m = new StandardMaterial();
  m.name = name;
  m.diffuse_color.set(spec.color[0], spec.color[1], spec.color[2], spec.alpha ?? 1);
  m.roughness_factor = spec.roughness;
  m.metallic_factor = spec.metallic ?? 0;
  m.ior_factor = spec.ior ?? 1.5;
  if (spec.clearcoat !== undefined) {
    m.clearcoat_factor = spec.clearcoat;
    m.clearcoat_roughness_factor = spec.clearcoatRoughness ?? 0.08;
  }
  if (spec.blend) {
    m.transparency_mode = TransparencyMode.Transparent;
  }
  if (spec.oit) {
    m.transparency_order = "oit";
  }
  if (spec.transmission !== undefined) {
    m.transmission_factor = spec.transmission;
  }
  if (spec.doubleSided) {
    m.draw_side = DrawSide.Double;
  }
  if (spec.attenuationColor !== undefined) {
    m.attenuation_color.set(spec.attenuationColor[0], spec.attenuationColor[1], spec.attenuationColor[2], 1);
  }
  if (spec.attenuationDistance !== undefined) {
    m.attenuation_distance = spec.attenuationDistance;
  }
  if (spec.thickness !== undefined) {
    m.thickness_factor = spec.thickness;
  }
  return m;
}

// ------------------------------------------------------------------------------------------- scene assembly

export interface M2GlassPanelMeta {
  readonly name: string;
  readonly center: Triple;
  readonly thicknessM: number;
  readonly ior: number;
  readonly attenuationColor: Triple;
  readonly attenuationDistance: number;
}

export function createM2DirectShadowsScene() {
  const scene = new Scene();
  const neutralEnv = makeConstantEnvTexture(0x2d1f); // ~0.08 linear
  const darkStudioEnv = makeConstantEnvTexture(0x2000); // ~0.0078 linear (clean dark studio for local lights)
  scene.lights.environment = neutralEnv;
  scene.volumetrics.configureHeight({ enabled: false, froxelEnabled: false, shadows: false });
  scene.contactShadows.enabled = true;
  scene.contactShadows.surfaceThickness = 0.035;

  let meshCount = 0;

  const addMesh = (
    name: string,
    geo: Geometry,
    mat: StandardMaterial,
    pos: Triple,
    castShadow = true,
    receiveShadow = true
  ): Mesh => {
    const mesh = Mesh.from(geo, mat);
    mesh.name = name;
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.castShadow = castShadow;
    mesh.receiveShadow = receiveShadow;
    mesh.updateMatrices();
    scene.add(mesh);
    meshCount++;
    return mesh;
  };

  // Shared materials
  const matFloor = makeMat("M2 Stone Floor", { color: [0.68, 0.67, 0.65], roughness: 0.78 });
  const matWall = makeMat("M2 Matte Wall", { color: [0.76, 0.75, 0.73], roughness: 0.85 });
  const matDarkWall = makeMat("M2 Studio Enclosure", { color: [0.32, 0.33, 0.36], roughness: 0.82 });
  const matPillar = makeMat("M2 Warm Concrete", { color: [0.62, 0.56, 0.50], roughness: 0.68 });
  const matWood = makeMat("M2 Slender Wood", { color: [0.46, 0.30, 0.18], roughness: 0.45 });
  const matGrass = makeMat("M2 Contact Grass Blades", { color: [0.18, 0.44, 0.14], roughness: 0.72 });
  const matThinWall = makeMat("M2 Thin 2cm Wall", { color: [0.58, 0.42, 0.36], roughness: 0.75 });
  const matDynamicCaster = makeMat("M2 Dynamic Blocker", { color: [0.72, 0.24, 0.18], roughness: 0.42 });
  const matWhiteBoard = makeMat("M2 Optical Receiver Board", { color: [0.86, 0.86, 0.86], roughness: 0.90 });

  // =========================================================================
  // ZONE 1 (x = 0, z = 0): Sun penumbra, 0-25 cm contact shadows, 2 cm thin wall
  // =========================================================================
  addMesh("Z1 Floor", boxGeometry("z1-floor", 14, 0.2, 14), matFloor, [0, -0.1, 0], false, true);
  addMesh("Z1 Back Wall", boxGeometry("z1-back", 14, 4.2, 0.3), matWall, [0, 2.1, -5.5], true, true);

  // Row of slender columns + louver blinds casting structured soft penumbras
  const slenderColGeo = cylinderGeometry("z1-col", 0.08, 2.6, 20);
  for (let i = 0; i < 4; i++) {
    addMesh(`Z1 Slender Column ${i}`, slenderColGeo, matPillar, [-3.4 + i * 0.75, 1.3, -2.0], true, true);
  }
  const louverBarGeo = boxGeometry("z1-louver", 2.4, 0.05, 0.12);
  for (let k = 0; k < 6; k++) {
    addMesh(`Z1 Louver Slat ${k}`, louverBarGeo, matPillar, [-2.2, 1.05 + k * 0.22, -0.9], true, true);
  }

  // Slender-legged table (r = 1.5 cm legs resting cleanly at y = 0 -> tests 0-25 cm contact & 1.5 cm CWBVH start)
  addMesh("Z1 Table Top", boxGeometry("z1-table-top", 1.35, 0.05, 0.85), matWood, [0.3, 0.78, -0.5], true, true);
  const legGeo = cylinderGeometry("z1-table-leg", 0.015, 0.76, 14);
  for (const [lx, lz] of [[-0.58, -0.34], [0.58, -0.34], [-0.58, 0.34], [0.58, 0.34]] as const) {
    addMesh(`Z1 Table Leg (${lx},${lz})`, legGeo, matWood, [0.3 + lx, 0.38, -0.5 + lz], true, true);
  }

  // 0-25 cm ground-contact fine ribs & grass tufts (heights 0.04..0.24 m, 1.5 cm thick)
  const grassBladeGeo = boxGeometry("z1-contact-blade", 0.018, 0.16, 0.018);
  const shortBlockGeo = boxGeometry("z1-contact-rib", 0.04, 0.09, 0.55);
  for (let gx = 0; gx < 6; gx++) {
    for (let gz = 0; gz < 4; gz++) {
      const hScale = 0.45 + ((gx * 3 + gz) % 5) * 0.26;
      const blade = addMesh(
        `Z1 Contact Blade ${gx}_${gz}`,
        grassBladeGeo,
        matGrass,
        [-0.5 + gx * 0.14 + (gz & 1) * 0.05, 0.08 * hScale, 1.15 + gz * 0.16],
        true,
        true
      );
      blade.localTransform.scale.set(1, hScale, 1);
      blade.updateMatrices();
    }
  }
  for (let r = 0; r < 5; r++) {
    addMesh(`Z1 Contact Rib ${r}`, shortBlockGeo, matPillar, [-1.45 + r * 0.16, 0.045, 1.35], true, true);
  }

  // 2 cm ultra-thin wall blocking oblique sunlight (tests zero thin-wall light leak on back shadow zone)
  addMesh("Z1 Thin 2cm Wall", boxGeometry("z1-thin-wall", 0.02, 2.2, 3.0), matThinWall, [2.75, 1.1, -0.4], true, true);
  addMesh("Z1 Thin Wall Back Floor Strip", boxGeometry("z1-thin-floor", 2.0, 0.02, 2.6), matWhiteBoard, [1.65, 0.01, -0.4], false, true);

  // Dynamic occluder box & slender rod in Zone 1 (parked outside test floor when static, sweeps through sun when active)
  const z1MovingBox = addMesh("Z1 Moving Blocker Box", boxGeometry("z1-dyn-box", 0.65, 0.65, 0.65), matDynamicCaster, [4.6, 1.45, -1.5], true, true);
  const z1MovingRod = addMesh("Z1 Moving Slender Rod", cylinderGeometry("z1-dyn-rod", 0.025, 2.1, 14), matDynamicCaster, [4.2, 1.05, 0.8], true, true);

  // =========================================================================
  // ZONE 2 (x = 28, z = 0): Multi-size single/two-sided RectAreaLights (MegaLightsV2)
  // =========================================================================
  const z2X = 28.0;
  addMesh("Z2 Floor", boxGeometry("z2-floor", 12, 0.2, 12), matFloor, [z2X, -0.1, 0], false, true);
  addMesh("Z2 Roof", boxGeometry("z2-roof", 12, 0.25, 12), matDarkWall, [z2X, 4.6, 0], true, true);
  addMesh("Z2 Back Wall", boxGeometry("z2-back", 12, 4.6, 0.25), matWall, [z2X, 2.3, -5.0], true, true);
  addMesh("Z2 Left Wall", boxGeometry("z2-left", 0.25, 4.6, 12), matDarkWall, [z2X - 5.9, 2.3, 0], true, true);
  addMesh("Z2 Right Wall", boxGeometry("z2-right", 0.25, 4.6, 12), matDarkWall, [z2X + 5.9, 2.3, 0], true, true);

  // Roughness sweep ramp slabs (0.02 .. 0.90) + clearcoat spheres + shadow-casting blockers
  const z2Roughness = [0.02, 0.12, 0.30, 0.55, 0.90] as const;
  const slabGeo = boxGeometry("z2-slab", 1.15, 0.12, 2.8);
  const sphGeo = sphereGeometry("z2-sphere", 0.38, 36, 24);
  z2Roughness.forEach((r, idx) => {
    const sx = z2X + (idx - 2) * 1.38;
    addMesh(
      `Z2 Roughness Slab r=${r}`,
      slabGeo,
      makeMat(`Z2 Metal Slab r=${r}`, { color: [0.85, 0.82, 0.78], roughness: r, metallic: idx < 3 ? 0.92 : 0.0 }),
      [sx, 0.06, 0.2],
      true,
      true
    );
    addMesh(
      `Z2 Coat Sphere r=${r}`,
      sphGeo,
      makeMat(`Z2 Clearcoat Sphere r=${r}`, {
        color: idx % 2 === 0 ? [0.16, 0.34, 0.62] : [0.68, 0.22, 0.18],
        roughness: Math.min(0.85, r + 0.15),
        metallic: idx === 1 ? 0.85 : 0.0,
        clearcoat: idx >= 2 ? 0.95 : 0.0,
        clearcoatRoughness: 0.06
      }),
      [sx, 0.52, -1.6],
      true,
      true
    );
  });
  // Area-light soft-shadow blockers (thin pillar + overhead baffle)
  addMesh("Z2 Shadow Blocker Pillar", cylinderGeometry("z2-blocker-col", 0.14, 2.4, 20), matPillar, [z2X - 1.2, 1.2, 0.3], true, true);
  addMesh("Z2 Shadow Blocker Baffle", boxGeometry("z2-blocker-baffle", 1.5, 0.08, 0.55), matPillar, [z2X + 1.5, 2.15, -0.4], true, true);

  // 4 multi-size RectAreaLights (large overhead, narrow strip, two-sided lightbox, unshadowed fill)
  const z2RectOverhead = new RectAreaLight();
  z2RectOverhead.name = "Z2 Large Overhead Rect";
  z2RectOverhead.width = 3.2;
  z2RectOverhead.height = 1.8;
  z2RectOverhead.color.set(1.0, 0.94, 0.84, 1);
  z2RectOverhead.intensity = 220;
  z2RectOverhead.distance = 0.0;
  z2RectOverhead.twoSided = false;
  z2RectOverhead.casts_shadow = true;
  z2RectOverhead.areaRole = "direct";
  z2RectOverhead.localTransform.position.set(z2X - 0.6, 3.85, -0.4);
  orientForward(z2RectOverhead, [0, -1, 0], [0, 0, -1]);
  z2RectOverhead.updateMatrices();
  scene.add(z2RectOverhead);

  const z2RectStrip = new RectAreaLight();
  z2RectStrip.name = "Z2 Narrow Strip Rect";
  z2RectStrip.width = 2.8;
  z2RectStrip.height = 0.16;
  z2RectStrip.color.set(0.76, 0.88, 1.0, 1);
  z2RectStrip.intensity = 150;
  z2RectStrip.distance = 0.0;
  z2RectStrip.twoSided = false;
  z2RectStrip.casts_shadow = true;
  z2RectStrip.areaRole = "direct";
  z2RectStrip.localTransform.position.set(z2X + 0.5, 2.95, 2.4);
  orientForward(z2RectStrip, [0, -0.42, -0.91], [0, 1, 0]);
  z2RectStrip.updateMatrices();
  scene.add(z2RectStrip);

  const z2RectTwoSided = new RectAreaLight();
  z2RectTwoSided.name = "Z2 Two-Sided Lightbox";
  z2RectTwoSided.width = 1.1;
  z2RectTwoSided.height = 1.5;
  z2RectTwoSided.color.set(1.0, 0.78, 0.56, 1);
  z2RectTwoSided.intensity = 140;
  z2RectTwoSided.distance = 0.0;
  z2RectTwoSided.twoSided = true;
  z2RectTwoSided.casts_shadow = true;
  z2RectTwoSided.areaRole = "direct";
  z2RectTwoSided.localTransform.position.set(z2X - 3.2, 1.65, -0.8);
  orientForward(z2RectTwoSided, [1, -0.1, 0.25], [0, 1, 0]);
  z2RectTwoSided.updateMatrices();
  scene.add(z2RectTwoSided);

  const z2RectUnshadowed = new RectAreaLight();
  z2RectUnshadowed.name = "Z2 Unshadowed Fill Rect";
  z2RectUnshadowed.width = 1.2;
  z2RectUnshadowed.height = 0.8;
  z2RectUnshadowed.color.set(0.82, 0.90, 1.0, 1);
  z2RectUnshadowed.intensity = 32;
  z2RectUnshadowed.distance = 0.0;
  z2RectUnshadowed.twoSided = false;
  z2RectUnshadowed.casts_shadow = false;
  z2RectUnshadowed.areaRole = "direct";
  z2RectUnshadowed.localTransform.position.set(z2X + 3.4, 2.0, 1.8);
  orientForward(z2RectUnshadowed, [-0.85, -0.25, -0.46], [0, 1, 0]);
  z2RectUnshadowed.updateMatrices();
  scene.add(z2RectUnshadowed);

  const z2Lights = [
    { light: z2RectOverhead, baseIntensity: 220 },
    { light: z2RectStrip, baseIntensity: 150 },
    { light: z2RectTwoSided, baseIntensity: 140 },
    { light: z2RectUnshadowed, baseIntensity: 32 }
  ];

  // =========================================================================
  // ZONE 3 (x = -28, z = 0): Local VSM 90-degree cubemap seam + 8 dynamic point/spot lights
  // =========================================================================
  const z3X = -28.0;
  addMesh("Z3 Floor", boxGeometry("z3-floor", 12, 0.2, 12), matFloor, [z3X, -0.1, 0], false, true);
  addMesh("Z3 Roof", boxGeometry("z3-roof", 12, 0.25, 12), matDarkWall, [z3X, 4.6, 0], true, true);
  addMesh("Z3 Back Wall", boxGeometry("z3-back", 12, 4.6, 0.25), matWhiteBoard, [z3X, 2.3, -4.4], true, true);
  addMesh("Z3 Left Wall", boxGeometry("z3-left", 0.25, 4.6, 12), matWhiteBoard, [z3X - 4.4, 2.3, 0], true, true);
  addMesh("Z3 Right Wall", boxGeometry("z3-right", 0.25, 4.6, 12), matDarkWall, [z3X + 5.6, 2.3, 0], true, true);

  // Seam-straddling casters: a vertical post & horizontal crossbar directly on the 45-degree cube seam
  // of hero PointLight #0 at (z3X - 1.2, 1.85, -1.2):
  //   plane x - z = 0 relative to light hits Back Wall at (z3X - 1.2 - 3.2, y, -4.4) and (z3X - 1.2 + 3.2, y, -4.4)
  //   plane y - (-z) = 0 hits Back Wall horizontally, so BOTH vertical and horizontal 90-deg cube face seams
  //   cut right across the shadow edges on Z3 Back Wall & Floor!
  addMesh("Z3 Seam Post A", cylinderGeometry("z3-seam-post-a", 0.08, 2.8, 20), matPillar, [z3X - 2.35, 1.4, -2.35], true, true);
  addMesh("Z3 Seam Post B", cylinderGeometry("z3-seam-post-b", 0.08, 2.8, 20), matPillar, [z3X + 0.05, 1.4, -2.45], true, true);
  addMesh("Z3 Seam Crossbar", boxGeometry("z3-seam-bar", 3.4, 0.10, 0.10), matPillar, [z3X - 1.1, 1.85, -2.65], true, true);
  addMesh("Z3 Center Pedestal", boxGeometry("z3-pedestal", 0.7, 0.9, 0.7), matPillar, [z3X + 1.4, 0.45, -1.1], true, true);

  interface DynamicLocalEntry {
    readonly light: PointLight | SpotLight;
    readonly basePos: Triple;
    readonly baseDir?: Triple;
    readonly baseIntensity: number;
    readonly orbitR: number;
    readonly speed: number;
    readonly phase: number;
  }
  const z3Lights: DynamicLocalEntry[] = [];
  const z3PointConfigs: ReadonlyArray<{ pos: Triple; color: Triple; intensity: number; radius: number; orbitR: number }> = [
    { pos: [z3X - 1.2, 1.85, -1.2], color: [1.0, 0.92, 0.80], intensity: 52, radius: 0.07, orbitR: 0.85 },
    { pos: [z3X + 1.8, 2.25, -0.4], color: [0.65, 0.85, 1.0], intensity: 34, radius: 0.06, orbitR: 1.05 },
    { pos: [z3X - 2.6, 2.55, 1.4], color: [1.0, 0.68, 0.48], intensity: 28, radius: 0.06, orbitR: 0.90 },
    { pos: [z3X + 2.4, 1.65, 1.6], color: [0.70, 1.0, 0.76], intensity: 26, radius: 0.05, orbitR: 0.95 }
  ];
  z3PointConfigs.forEach((cfg, idx) => {
    const p = new PointLight();
    p.name = `Z3 LocalVSM Point ${idx}`;
    p.color.set(cfg.color[0], cfg.color[1], cfg.color[2], 1);
    p.intensity = cfg.intensity;
    p.distance = 32.0;
    p.radius = cfg.radius;
    p.casts_shadow = true;
    p.localTransform.position.set(cfg.pos[0], cfg.pos[1], cfg.pos[2]);
    p.updateMatrices();
    scene.add(p);
    z3Lights.push({
      light: p,
      basePos: cfg.pos,
      baseIntensity: cfg.intensity,
      orbitR: cfg.orbitR,
      speed: 1.8 + idx * 0.35,
      phase: idx * 1.57
    });
  });

  const z3SpotConfigs: ReadonlyArray<{ pos: Triple; target: Triple; color: Triple; intensity: number }> = [
    { pos: [z3X - 0.6, 3.85, 1.4], target: [z3X - 1.4, 0.6, -3.2], color: [1.0, 0.86, 0.68], intensity: 46 },
    { pos: [z3X + 2.1, 3.85, 0.8], target: [z3X + 0.8, 0.4, -2.5], color: [0.68, 0.82, 1.0], intensity: 42 },
    { pos: [z3X - 3.1, 3.65, -0.6], target: [z3X - 1.2, 0.2, -1.8], color: [1.0, 0.62, 0.74], intensity: 36 },
    { pos: [z3X + 0.6, 3.75, -0.2], target: [z3X + 1.8, 0.4, -1.4], color: [0.76, 1.0, 0.82], intensity: 34 }
  ];
  z3SpotConfigs.forEach((cfg, idx) => {
    const s = new SpotLight();
    s.name = `Z3 LocalVSM Spot ${idx}`;
    s.color.set(cfg.color[0], cfg.color[1], cfg.color[2], 1);
    s.intensity = cfg.intensity;
    s.distance = 32.0;
    s.angle = 0.68;
    s.penumbra = 0.25;
    s.radius = 0.06;
    s.casts_shadow = true;
    s.localTransform.position.set(cfg.pos[0], cfg.pos[1], cfg.pos[2]);
    const dir: Triple = [
      cfg.target[0] - cfg.pos[0],
      cfg.target[1] - cfg.pos[1],
      cfg.target[2] - cfg.pos[2]
    ];
    orientForward(s, dir, [0, 1, 0]);
    s.updateMatrices();
    scene.add(s);
    z3Lights.push({
      light: s,
      basePos: cfg.pos,
      baseDir: dir,
      baseIntensity: cfg.intensity,
      orbitR: 0.75,
      speed: 2.1 + idx * 0.28,
      phase: idx * 1.1 + 0.4
    });
  });

  // =========================================================================
  // ZONE 4 (x = 0, z = -26): Colored transparent glass transmission + fog-off SharedShadowVolume
  // =========================================================================
  const z4Z = -26.0;
  addMesh("Z4 White Receiver Floor", boxGeometry("z4-floor", 12, 0.2, 12), matWhiteBoard, [0, -0.1, z4Z], false, true);

  // 3 solid-slab colored transparent glass panels (4 cm thick, explicit Beer-Lambert attenuation + IOR 1.5)
  const glassSpecs: ReadonlyArray<{
    name: string;
    x: number;
    color: Triple;
    attenColor: Triple;
    attenDist: number;
    thickness: number;
  }> = [
    { name: "Z4 Ruby Glass", x: -2.2, color: [0.92, 0.14, 0.14], attenColor: [0.92, 0.10, 0.10], attenDist: 0.08, thickness: 0.04 },
    { name: "Z4 Emerald Glass", x: -0.6, color: [0.14, 0.88, 0.28], attenColor: [0.12, 0.88, 0.24], attenDist: 0.08, thickness: 0.04 },
    { name: "Z4 Cobalt Glass", x: 1.0, color: [0.18, 0.36, 0.95], attenColor: [0.14, 0.34, 0.95], attenDist: 0.08, thickness: 0.04 }
  ];
  const glassPanelsMeta: M2GlassPanelMeta[] = [];
  for (const g of glassSpecs) {
    const gMat = makeMat(g.name, {
      color: g.color,
      roughness: 0.06,
      alpha: 0.36,
      blend: true,
      transmission: 0.95,
      doubleSided: true,
      ior: 1.5,
      attenuationColor: g.attenColor,
      attenuationDistance: g.attenDist,
      thickness: g.thickness
    });
    const center: Triple = [g.x, 1.05, z4Z - 0.2];
    addMesh(g.name, boxGeometry(`z4-${g.name}`, 1.15, 1.8, g.thickness), gMat, center, true, true);
    glassPanelsMeta.push({
      name: g.name,
      center,
      thicknessM: g.thickness,
      ior: 1.5,
      attenuationColor: g.attenColor,
      attenuationDistance: g.attenDist
    });
  }

  // Opaque blocker wall + forward OIT translucent screen behind it (tests fog-off SharedShadowVolume!)
  addMesh("Z4 Opaque Shadow Blocker", boxGeometry("z4-shv-blocker", 1.3, 2.2, 0.16), matPillar, [3.35, 1.1, z4Z + 0.55], true, true);
  const shvScreenMat = makeMat("Z4 Forward OIT Receiver Screen", {
    color: [0.92, 0.94, 0.96],
    roughness: 0.72,
    alpha: 0.62,
    blend: true,
    oit: true,
    doubleSided: true
  });
  addMesh("Z4 Forward OIT Receiver Screen", boxGeometry("z4-shv-oit-screen", 2.2, 1.8, 0.03), shvScreenMat, [2.75, 0.95, z4Z - 0.85], false, true);

  // =========================================================================
  // ZONE 5 (x = 64, z = 0): 64 highly overlapping local lights + 2 cm thin wall
  // =========================================================================
  const z5X = 64.0;
  addMesh("Z5 Floor", boxGeometry("z5-floor", 18, 0.2, 18), matFloor, [z5X, -0.1, 0], false, true);
  addMesh("Z5 Roof", boxGeometry("z5-roof", 18, 0.25, 18), matDarkWall, [z5X, 5.2, 0], true, true);
  addMesh("Z5 Back Wall", boxGeometry("z5-back", 18, 5.2, 0.25), matWall, [z5X, 2.6, -8.5], true, true);
  addMesh("Z5 Left Wall", boxGeometry("z5-left", 0.25, 5.2, 18), matDarkWall, [z5X - 8.8, 2.6, 0], true, true);
  addMesh("Z5 Right Wall", boxGeometry("z5-right", 0.25, 5.2, 18), matDarkWall, [z5X + 8.8, 2.6, 0], true, true);

  // Sculptural pillars & glossy/matte targets inside 64-light hall
  const hallColGeo = cylinderGeometry("z5-col", 0.24, 3.6, 20);
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 4; col++) {
      addMesh(`Z5 Hall Pillar ${row}_${col}`, hallColGeo, matPillar, [z5X - 4.8 + col * 3.2, 1.8, -5.2 + row * 4.2], true, true);
    }
  }
  // 2 cm thin wall test compartment in Z5 (front side lit by strong shadowed spot/rect lights, back side dark!)
  addMesh("Z5 Thin 2cm Wall", boxGeometry("z5-thin-wall", 0.02, 2.6, 3.8), matThinWall, [z5X + 2.2, 1.3, -1.6], true, true);
  addMesh("Z5 Thin Wall Back Sidecap", boxGeometry("z5-thin-cap", 1.8, 2.6, 0.12), matDarkWall, [z5X + 3.1, 1.3, 0.3], true, true);
  addMesh("Z5 Thin Wall Back Floor", boxGeometry("z5-thin-back-floor", 1.8, 0.02, 3.6), matWhiteBoard, [z5X + 3.1, 0.01, -1.6], false, true);

  const z5Lights: { readonly light: PointLight | SpotLight | RectAreaLight; readonly baseIntensity: number }[] = [];
  // 64 highly overlapping lights: 28 points (12 shadowed, 16 unshadowed) + 24 spots (12 shadowed, 12 unshadowed) + 12 rects (8 shadowed, 4 unshadowed)
  for (let i = 0; i < 64; i++) {
    const gx = i % 8;
    const gz = Math.floor(i / 8);
    const px = z5X - 5.6 + gx * 1.55;
    const pz = -6.8 + gz * 1.55;
    const py = 2.4 + (i % 3) * 0.72;
    const hue = (i * 0.61803398875) % 1;
    const cr = 0.55 + 0.45 * Math.cos(hue * Math.PI * 2);
    const cg = 0.55 + 0.45 * Math.cos((hue + 0.333) * Math.PI * 2);
    const cb = 0.55 + 0.45 * Math.cos((hue + 0.667) * Math.PI * 2);
    if (i < 28) {
      const p = new PointLight();
      p.name = `Z5 Stress Point ${i}`;
      p.color.set(cr, cg, cb, 1);
      const baseIntensity = 9.5;
      p.intensity = baseIntensity;
      p.distance = 0.0;
      p.radius = 0.07;
      p.casts_shadow = i < 12;
      p.localTransform.position.set(px, py, pz);
      p.updateMatrices();
      scene.add(p);
      z5Lights.push({ light: p, baseIntensity });
    } else if (i < 52) {
      const s = new SpotLight();
      s.name = `Z5 Stress Spot ${i}`;
      s.color.set(cr, cg, cb, 1);
      const baseIntensity = 13.0;
      s.intensity = baseIntensity;
      s.distance = 0.0;
      s.angle = 0.85;
      s.penumbra = 0.3;
      s.radius = 0.06;
      s.casts_shadow = i < 40;
      s.localTransform.position.set(px, py + 0.8, pz);
      orientForward(s, [0, -1, 0.12 * ((i % 3) - 1)], [0, 0, -1]);
      s.updateMatrices();
      scene.add(s);
      z5Lights.push({ light: s, baseIntensity });
    } else {
      const r = new RectAreaLight();
      r.name = `Z5 Stress Rect ${i}`;
      r.width = 1.4;
      r.height = 0.7;
      r.color.set(cr, cg, cb, 1);
      const baseIntensity = 22.0;
      r.intensity = baseIntensity;
      r.distance = 0.0;
      r.twoSided = i % 2 === 0;
      r.casts_shadow = i < 60;
      r.areaRole = "direct";
      r.localTransform.position.set(px, 4.1, pz);
      orientForward(r, [0, -1, 0], [0, 0, -1]);
      r.updateMatrices();
      scene.add(r);
      z5Lights.push({ light: r, baseIntensity });
    }
  }

  // =========================================================================
  // ZONE 6 (x = -28, z = -26): 60 FPS Combined Dynamic Bay
  // =========================================================================
  const z6X = -28.0;
  const z6Z = -26.0;
  addMesh("Z6 Floor", boxGeometry("z6-floor", 14, 0.2, 14), matFloor, [z6X, -0.1, z6Z], false, true);
  addMesh("Z6 Back Wall", boxGeometry("z6-back", 12, 3.8, 0.25), matWall, [z6X, 1.9, z6Z - 4.8], true, true);
  addMesh("Z6 Static Pillar L", cylinderGeometry("z6-col-l", 0.16, 2.8, 20), matPillar, [z6X - 2.2, 1.4, z6Z - 1.2], true, true);
  addMesh("Z6 Static Pillar R", cylinderGeometry("z6-col-r", 0.16, 2.8, 20), matPillar, [z6X + 2.2, 1.4, z6Z - 1.2], true, true);
  addMesh(
    "Z6 Glossy Table",
    boxGeometry("z6-glossy-table", 3.4, 0.2, 1.6),
    makeMat("Z6 Glossy Table", { color: [0.78, 0.76, 0.74], roughness: 0.14, metallic: 0.75 }),
    [z6X, 0.1, z6Z - 0.6],
    true,
    true
  );

  // Fast moving blocker box + slender rod sweeping across sunlight & local beams
  const z6MovingBox = addMesh("Z6 Fast Blocker Box", boxGeometry("z6-fast-box", 0.72, 0.72, 0.72), matDynamicCaster, [z6X - 2.6, 1.35, z6Z - 0.8], true, true);
  const z6MovingRod = addMesh("Z6 Fast Slender Rod", cylinderGeometry("z6-fast-rod", 0.03, 2.6, 16), matDynamicCaster, [z6X + 2.6, 1.3, z6Z + 0.3], true, true);

  // 8 dynamic point/spot lights + 4 dynamic RectAreaLights in Zone 6
  const z6LocalLights: DynamicLocalEntry[] = [];
  for (let i = 0; i < 4; i++) {
    const p = new PointLight();
    p.name = `Z6 Dyn Point ${i}`;
    const cols: Triple[] = [[1.0, 0.55, 0.35], [0.35, 0.75, 1.0], [0.45, 1.0, 0.55], [1.0, 0.45, 0.85]];
    p.color.set(cols[i]![0], cols[i]![1], cols[i]![2], 1);
    p.intensity = 28;
    p.distance = 32.0;
    p.radius = 0.06;
    p.casts_shadow = true;
    const basePos: Triple = [z6X + (i - 1.5) * 1.6, 2.0 + (i % 2) * 0.45, z6Z - 0.6 + ((i % 2) - 0.5) * 1.8];
    p.localTransform.position.set(basePos[0], basePos[1], basePos[2]);
    p.updateMatrices();
    scene.add(p);
    z6LocalLights.push({ light: p, basePos, baseIntensity: 28, orbitR: 1.3, speed: 2.3 + i * 0.3, phase: i * 1.5 });
  }
  for (let i = 0; i < 4; i++) {
    const s = new SpotLight();
    s.name = `Z6 Dyn Spot ${i}`;
    const cols: Triple[] = [[1.0, 0.88, 0.55], [0.55, 0.92, 1.0], [1.0, 0.62, 0.62], [0.75, 1.0, 0.65]];
    s.color.set(cols[i]![0], cols[i]![1], cols[i]![2], 1);
    s.intensity = 34;
    s.distance = 32.0;
    s.angle = 0.65;
    s.penumbra = 0.22;
    s.radius = 0.06;
    s.casts_shadow = true;
    const basePos: Triple = [z6X + (i - 1.5) * 1.8, 3.6, z6Z + 1.2];
    const baseDir: Triple = [0, -1, -0.45];
    s.localTransform.position.set(basePos[0], basePos[1], basePos[2]);
    orientForward(s, baseDir, [0, 1, 0]);
    s.updateMatrices();
    scene.add(s);
    z6LocalLights.push({ light: s, basePos, baseDir, baseIntensity: 34, orbitR: 1.0, speed: 2.0 + i * 0.25, phase: i * 1.2 + 0.5 });
  }

  const z6RectLights: { readonly light: RectAreaLight; readonly basePos: Triple; readonly baseIntensity: number; readonly phase: number }[] = [];
  for (let i = 0; i < 4; i++) {
    const r = new RectAreaLight();
    r.name = `Z6 Dyn Rect ${i}`;
    r.width = i % 2 === 0 ? 1.8 : 1.1;
    r.height = i % 2 === 0 ? 0.35 : 0.75;
    const cols: Triple[] = [[1.0, 0.90, 0.75], [0.70, 0.86, 1.0], [1.0, 0.76, 0.60], [0.76, 1.0, 0.84]];
    r.color.set(cols[i]![0], cols[i]![1], cols[i]![2], 1);
    r.intensity = 65;
    r.distance = 0.0;
    r.twoSided = i === 2;
    r.casts_shadow = true;
    r.areaRole = "direct";
    const basePos: Triple = [z6X + (i - 1.5) * 1.7, 3.25, z6Z - 1.6];
    r.localTransform.position.set(basePos[0], basePos[1], basePos[2]);
    orientForward(r, [0, -1, 0.15], [0, 0, -1]);
    r.updateMatrices();
    scene.add(r);
    z6RectLights.push({ light: r, basePos, baseIntensity: 65, phase: i * 1.57 });
  }

  // =========================================================================
  // ZONE 7 (x = -64, z = 0): Pure-white matte studio for large-radius soft-shadow stress testing
  // Exposes 8x8 tile-dilation stairs, 4-tap PCSS blocker rings, dynamic coarse-mip stepping,
  // and MegaLightsV2 wide-penumbra noise on smooth pure-white walls & floor.
  // =========================================================================
  const z7X = -64.0;
  const matPureWhite = makeMat("M2 Pure White Matte Wall", { color: [0.88, 0.88, 0.88], roughness: 0.90 });
  const matPureWhiteFloor = makeMat("M2 Pure White Matte Floor", { color: [0.84, 0.84, 0.84], roughness: 0.88 });
  addMesh("Z7 Floor", boxGeometry("z7-floor", 12, 0.2, 12), matPureWhiteFloor, [z7X, -0.1, 0], false, true);
  addMesh("Z7 Roof", boxGeometry("z7-roof", 12, 0.25, 12), matPureWhite, [z7X, 4.6, 0], true, true);
  addMesh("Z7 Back Wall", boxGeometry("z7-back", 12, 4.6, 0.25), matPureWhite, [z7X, 2.3, -4.4], true, true);
  addMesh("Z7 Left Wall", boxGeometry("z7-left", 0.25, 4.6, 12), matPureWhite, [z7X - 4.8, 2.3, 0], true, true);
  addMesh("Z7 Right Wall", boxGeometry("z7-right", 0.25, 4.6, 12), matPureWhite, [z7X + 4.8, 2.3, 0], true, true);
  addMesh("Z7 Front Wall", boxGeometry("z7-front", 12, 4.6, 0.25), matPureWhite, [z7X, 2.3, 5.4], true, true);

  // Close-range pillars & vertical baffle casting 35-95 px wide soft penumbras onto back wall & floor
  addMesh("Z7 Pillar Left", cylinderGeometry("z7-col-l", 0.11, 3.6, 24), matPillar, [z7X - 1.35, 1.8, -1.85], true, true);
  addMesh("Z7 Pillar Right", cylinderGeometry("z7-col-r", 0.13, 3.6, 24), matPillar, [z7X + 1.15, 1.8, -1.65], true, true);
  addMesh("Z7 Vertical Baffle", boxGeometry("z7-baffle", 0.10, 2.6, 0.72), matPillar, [z7X - 0.15, 1.3, -1.55], true, true);
  addMesh("Z7 Low Contact Block", boxGeometry("z7-contact-blk", 0.55, 0.36, 0.45), matPillar, [z7X + 2.25, 0.18, -2.1], true, true);

  // Local VSM path (<= 8 shadowed local lights): r = 0.25 m Point, r = 0.14 m Point, r = 0.18 m Spot
  const z7LocalLights: DynamicLocalEntry[] = [];
  {
    const pBig = new PointLight();
    pBig.name = "Z7 Hero Large-Radius Point (r=0.25m)";
    pBig.color.set(1.0, 0.96, 0.90, 1);
    pBig.intensity = 58;
    pBig.distance = 28.0;
    pBig.radius = 0.25;
    pBig.casts_shadow = true;
    const basePos: Triple = [z7X - 2.25, 2.05, -0.35];
    pBig.localTransform.position.set(basePos[0], basePos[1], basePos[2]);
    pBig.updateMatrices();
    scene.add(pBig);
    z7LocalLights.push({ light: pBig, basePos, baseIntensity: 58, orbitR: 0.72, speed: 1.9, phase: 0.0 });
  }
  {
    const pMed = new PointLight();
    pMed.name = "Z7 Medium-Large Point (r=0.14m)";
    pMed.color.set(0.86, 0.93, 1.0, 1);
    pMed.intensity = 42;
    pMed.distance = 28.0;
    pMed.radius = 0.14;
    pMed.casts_shadow = true;
    const basePos: Triple = [z7X + 2.1, 1.85, -0.25];
    pMed.localTransform.position.set(basePos[0], basePos[1], basePos[2]);
    pMed.updateMatrices();
    scene.add(pMed);
    z7LocalLights.push({ light: pMed, basePos, baseIntensity: 42, orbitR: 0.65, speed: 2.25, phase: 1.8 });
  }
  {
    const sWide = new SpotLight();
    sWide.name = "Z7 Large-Radius Spot (r=0.18m)";
    sWide.color.set(1.0, 0.92, 0.82, 1);
    sWide.intensity = 66;
    sWide.distance = 28.0;
    sWide.angle = 0.78;
    sWide.penumbra = 0.30;
    sWide.radius = 0.18;
    sWide.casts_shadow = true;
    const basePos: Triple = [z7X + 0.15, 3.35, 1.15];
    const baseDir: Triple = [-0.25, -0.62, -1.0];
    sWide.localTransform.position.set(basePos[0], basePos[1], basePos[2]);
    orientForward(sWide, baseDir, [0, 1, 0]);
    sWide.updateMatrices();
    scene.add(sWide);
    z7LocalLights.push({ light: sWide, basePos, baseDir, baseIntensity: 66, orbitR: 0.58, speed: 1.7, phase: 3.1 });
  }

  // MegaLightsV2 path in Zone 7: 2 shadowed RectAreaLights + 9 shadowed large-radius Point/Spot lights
  // (forces MegaLightsV2 stochastic trace + ReBlurLite on pure white walls & wide penumbras)
  const z7MegaLocalLights: DynamicLocalEntry[] = [];
  const z7MegaRectLights: { readonly light: RectAreaLight; readonly basePos: Triple; readonly baseIntensity: number; readonly phase: number }[] = [];
  for (let i = 0; i < 9; i++) {
    const isSpot = i >= 5;
    const fx = (i - 4) * 0.72;
    const basePos: Triple = [z7X + fx, 2.0 + (i % 3) * 0.45, 0.25 + (i % 2) * 0.65];
    if (!isSpot) {
      const p = new PointLight();
      p.name = `Z7 Mega Point ${i}`;
      p.color.set(i % 2 === 0 ? 1.0 : 0.88, 0.94, i % 2 === 0 ? 0.88 : 1.0, 1);
      p.intensity = 10.0;
      p.distance = 26.0;
      p.radius = i % 2 === 0 ? 0.22 : 0.14;
      p.casts_shadow = true;
      p.localTransform.position.set(basePos[0], basePos[1], basePos[2]);
      p.updateMatrices();
      scene.add(p);
      z7MegaLocalLights.push({ light: p, basePos, baseIntensity: 10.0, orbitR: 0.55, speed: 1.8 + i * 0.15, phase: i * 0.9 });
    } else {
      const s = new SpotLight();
      s.name = `Z7 Mega Spot ${i}`;
      s.color.set(0.96, 0.93, 0.88, 1);
      s.intensity = 15.0;
      s.distance = 26.0;
      s.angle = 0.76;
      s.penumbra = 0.28;
      s.radius = 0.18;
      s.casts_shadow = true;
      const baseDir: Triple = [-fx * 0.18, -0.55, -1.0];
      s.localTransform.position.set(basePos[0], basePos[1] + 0.5, basePos[2]);
      orientForward(s, baseDir, [0, 1, 0]);
      s.updateMatrices();
      scene.add(s);
      z7MegaLocalLights.push({ light: s, basePos: [basePos[0], basePos[1] + 0.5, basePos[2]], baseDir, baseIntensity: 15.0, orbitR: 0.50, speed: 2.0 + i * 0.12, phase: i * 1.1 });
    }
  }
  for (let i = 0; i < 2; i++) {
    const r = new RectAreaLight();
    r.name = `Z7 Mega Rect ${i}`;
    r.width = i === 0 ? 1.6 : 1.1;
    r.height = i === 0 ? 0.85 : 1.25;
    r.color.set(i === 0 ? 1.0 : 0.88, 0.95, i === 0 ? 0.90 : 1.0, 1);
    r.intensity = 52;
    r.distance = 0.0;
    r.twoSided = false;
    r.casts_shadow = true;
    r.areaRole = "direct";
    const basePos: Triple = [z7X + (i === 0 ? -1.85 : 1.85), 2.85, 0.55];
    r.localTransform.position.set(basePos[0], basePos[1], basePos[2]);
    orientForward(r, [i === 0 ? 0.35 : -0.35, -0.42, -0.84], [0, 1, 0]);
    r.updateMatrices();
    scene.add(r);
    z7MegaRectLights.push({ light: r, basePos, baseIntensity: 52, phase: i * 2.1 });
  }

  // =========================================================================
  // ZONE 8 (x = -64, z = -26): Pure-white wall oblique sun patch + fast-translating skylight shutter & thin baffle
  // Enclosed room blocks horizon completely so SkyEquirectBake cannot contaminate dynamic videoJod.
  // =========================================================================
  const z8X = -64.0;
  const z8Z = -26.0;
  addMesh("Z8 Floor", boxGeometry("z8-floor", 12, 0.2, 12), matPureWhiteFloor, [z8X, -0.1, z8Z], false, true);
  addMesh("Z8 Back Wall", boxGeometry("z8-back", 12, 4.8, 0.25), matPureWhite, [z8X, 2.4, z8Z - 4.4], true, true);
  addMesh("Z8 Left Wall", boxGeometry("z8-left", 0.25, 4.8, 12), matPureWhite, [z8X - 4.8, 2.4, z8Z], true, true);
  addMesh("Z8 Right Wall", boxGeometry("z8-right", 0.25, 4.8, 12), matPureWhite, [z8X + 4.8, 2.4, z8Z], true, true);
  addMesh("Z8 Front Wall", boxGeometry("z8-front", 12, 4.8, 0.25), matPureWhite, [z8X, 2.4, z8Z + 5.2], true, true);
  // Roof slabs leaving a skylight aperture positioned so oblique sun (elev=36, azim=26) projects a centered
  // bright patch across Z8 Back Wall (x in [-2.5, +2.3], y in [0, 2.9]) and foreground floor.
  addMesh("Z8 Roof Back", boxGeometry("z8-roof-back", 12, 0.25, 3.6), matPureWhite, [z8X, 4.7, z8Z - 4.0], true, true);
  addMesh("Z8 Roof Front", boxGeometry("z8-roof-front", 12, 0.25, 4.0), matPureWhite, [z8X, 4.7, z8Z + 3.6], true, true);
  addMesh("Z8 Roof Left", boxGeometry("z8-roof-left", 4.6, 0.25, 4.2), matPureWhite, [z8X - 3.5, 4.7, z8Z - 0.3], true, true);
  addMesh("Z8 Roof Right", boxGeometry("z8-roof-right", 2.4, 0.25, 4.2), matPureWhite, [z8X + 4.8, 4.7, z8Z - 0.3], true, true);

  // Angled static diagonal roof bar casting a clean slanted bright/dark sun edge across Z8 Back Wall
  const z8DiagonalBar = addMesh("Z8 Slanted Roof Bar", boxGeometry("z8-slant-bar", 4.8, 0.12, 0.32), matPillar, [z8X + 1.0, 4.45, z8Z - 0.9], true, true);
  z8DiagonalBar.localTransform.quaternion.set(0, Math.sin(0.38), 0, Math.cos(0.38));
  z8DiagonalBar.updateMatrices();

  // Static thin vertical fin near wall (tests contact shadow & oblique edge precision)
  addMesh("Z8 Static Thin Fin", boxGeometry("z8-static-fin", 0.03, 3.2, 0.65), matPillar, [z8X - 0.75, 1.6, z8Z - 2.65], true, true);

  // Fast-translating skylight shutter blade + fast-sliding thin vertical baffle (60 FPS dynamic stress!)
  const z8MovingShutter = addMesh("Z8 Fast Skylight Shutter", boxGeometry("z8-dyn-shutter", 1.15, 0.10, 3.8), matDynamicCaster, [z8X + 1.85, 4.15, z8Z - 0.8], true, true);
  z8MovingShutter.localTransform.quaternion.set(0, Math.sin(-0.22), 0, Math.cos(-0.22));
  z8MovingShutter.updateMatrices();
  const z8MovingBaffle = addMesh("Z8 Fast Thin Vertical Baffle", boxGeometry("z8-dyn-baffle", 0.03, 3.6, 0.75), matDynamicCaster, [z8X + 1.55, 1.8, z8Z - 2.35], true, true);
  z8MovingBaffle.localTransform.quaternion.set(0, Math.sin(0.28), 0, Math.cos(0.28));
  z8MovingBaffle.updateMatrices();

  // =========================================================================
  // Lighting presets & dynamic drivers
  // =========================================================================
  let sunDir: [number, number, number] = [0, 1, 0];
  let activePreset: M2LightPreset = "sun-only";

  function setSun(elevationDeg: number, azimuthDeg: number, intensity: number = M2_DEFAULT_SUN.intensity): void {
    const e = (elevationDeg * Math.PI) / 180;
    const a = (azimuthDeg * Math.PI) / 180;
    sunDir = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
    scene.physical_environment.setSolarEnabled(intensity > 0.001);
    scene.physical_environment.setSun(sunDir, [1.474 * intensity, 1.8504 * intensity, 1.91198 * intensity]);
  }

  function applyGroupIntensities(preset: M2LightPreset): void {
    const z2On = preset === "area-lights";
    const z3On = preset === "local-vsm-8";
    const z5On = preset === "stress-64";
    const z6On = preset === "dynamic-all";
    const z7LocalOn = preset === "white-local-soft";
    const z7MegaOn = preset === "white-mega-soft";

    for (const item of z2Lights) {
      item.light.intensity = z2On ? item.baseIntensity : 0;
    }
    for (const item of z3Lights) {
      item.light.intensity = z3On ? item.baseIntensity : 0;
    }
    for (const item of z5Lights) {
      item.light.intensity = z5On ? item.baseIntensity : 0;
    }
    for (const item of z6LocalLights) {
      item.light.intensity = z6On ? item.baseIntensity : 0;
    }
    for (const item of z6RectLights) {
      item.light.intensity = z6On ? item.baseIntensity : 0;
    }
    for (const item of z7LocalLights) {
      item.light.intensity = z7LocalOn ? item.baseIntensity : 0;
    }
    for (const item of z7MegaLocalLights) {
      item.light.intensity = z7MegaOn ? item.baseIntensity : 0;
    }
    for (const item of z7MegaRectLights) {
      item.light.intensity = z7MegaOn ? item.baseIntensity : 0;
    }
  }

  function setLightPreset(preset: string): void {
    const p: M2LightPreset =
      preset === "area-lights" ||
      preset === "local-vsm-8" ||
      preset === "stress-64" ||
      preset === "dynamic-all" ||
      preset === "white-local-soft" ||
      preset === "white-mega-soft" ||
      preset === "white-sun-slanted"
        ? preset
        : "sun-only";
    activePreset = p;
    applyGroupIntensities(p);

    if (p === "sun-only" || p === "dynamic-all") {
      scene.lights.environment = neutralEnv;
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSkyIblScale(1.0);
      setSun(M2_DEFAULT_SUN.elevationDeg, M2_DEFAULT_SUN.azimuthDeg, M2_DEFAULT_SUN.intensity);
    } else if (p === "white-sun-slanted") {
      scene.lights.environment = neutralEnv;
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSkyIblScale(1.0);
      // Oblique sun shining cleanly through Z8 roof skylight onto the pure-white back wall & floor
      setSun(36, 26, M2_DEFAULT_SUN.intensity);
    } else {
      // Closed studio rooms: authored ultra-low ambient so direct local lighting & shadows dominate cleanly
      // in BOTH EEngine and Cycles directIbl mode.
      scene.lights.environment = darkStudioEnv;
      scene.physical_environment.setSource("authored");
      scene.physical_environment.setSolarEnabled(false);
    }
  }

  function updateDynamic(motionSeconds: number, state: M2DynamicState): void {
    // 1. Sun elevation sweep (sunrise 14 deg -> high noon 74 deg)
    if (activePreset === "sun-only" || activePreset === "dynamic-all") {
      const elev = state.shutterAuto
        ? 16.0 + 54.0 * (0.5 - 0.5 * Math.cos(motionSeconds * 1.35))
        : M2_DEFAULT_SUN.elevationDeg;
      const azim = state.shutterAuto
        ? M2_DEFAULT_SUN.azimuthDeg + motionSeconds * 18.0
        : M2_DEFAULT_SUN.azimuthDeg;
      setSun(elev, azim, M2_DEFAULT_SUN.intensity);
    }

    // 2. High-speed moving blocker box & slender rod (in both Zone 1 and Zone 6)
    const z1Bx = state.movingBox ? -1.4 + Math.sin(motionSeconds * 3.8) * 2.4 : 4.6;
    const z1Rx = state.movingBox ? 0.6 + Math.cos(motionSeconds * 4.5) * 1.9 : 4.2;
    z1MovingBox.position.set(z1Bx, 1.45, -1.5);
    z1MovingBox.updateMatrices();
    z1MovingRod.position.set(z1Rx, 1.05, 0.8);
    z1MovingRod.updateMatrices();

    const z6Bx = state.movingBox ? z6X + Math.sin(motionSeconds * 3.6) * 2.7 : z6X - 2.6;
    const z6Rx = state.movingBox ? z6X + Math.cos(motionSeconds * 4.4) * 2.4 : z6X + 2.6;
    z6MovingBox.position.set(z6Bx, 1.35, z6Z - 0.8);
    z6MovingBox.updateMatrices();
    z6MovingRod.position.set(z6Rx, 1.3, z6Z + 0.3);
    z6MovingRod.updateMatrices();

    // Zone 8 fast-translating skylight shutter & thin vertical baffle slicing oblique sun patch on white wall
    const z8ShutterX = state.movingBox ? z8X + 1.85 - Math.sin(motionSeconds * 3.2) * 2.1 : z8X + 1.85;
    const z8BaffleX = state.movingBox ? z8X + 1.55 - Math.sin(motionSeconds * 2.8 + 0.3) * 1.85 : z8X + 1.55;
    z8MovingShutter.position.set(z8ShutterX, 4.15, z8Z - 0.8);
    z8MovingShutter.updateMatrices();
    z8MovingBaffle.position.set(z8BaffleX, 1.8, z8Z - 2.35);
    z8MovingBaffle.updateMatrices();

    // 3. 8 dynamic point/spot lights orbiting + pulsing in Zone 3, Zone 6, and Zone 7
    const updateDynList = (list: DynamicLocalEntry[], active: boolean, withPulse = true) => {
      for (const entry of list) {
        if (!active) {
          entry.light.intensity = 0;
          continue;
        }
        const a = motionSeconds * entry.speed + entry.phase;
        const ox = state.alcoveLightOrbit ? Math.cos(a) * entry.orbitR : 0;
        const oz = state.alcoveLightOrbit ? Math.sin(a) * entry.orbitR : 0;
        const pulse = state.alcoveLightOrbit && withPulse ? 0.65 + 0.35 * Math.sin(a * 1.7) : 1.0;
        entry.light.localTransform.position.set(
          entry.basePos[0] + ox,
          entry.basePos[1],
          entry.basePos[2] + oz
        );
        entry.light.intensity = entry.baseIntensity * pulse;
        entry.light.updateMatrices();
      }
    };
    updateDynList(z3Lights, activePreset === "local-vsm-8", true);
    updateDynList(z6LocalLights, activePreset === "dynamic-all", true);
    updateDynList(z7LocalLights, activePreset === "white-local-soft", false);
    updateDynList(z7MegaLocalLights, activePreset === "white-mega-soft", false);

    // 4. 4 dynamic RectAreaLights in Zone 6 + 2 dynamic RectAreaLights in Zone 7 MegaLightsV2
    for (const entry of z6RectLights) {
      if (activePreset !== "dynamic-all") {
        entry.light.intensity = 0;
        continue;
      }
      const a = motionSeconds * 2.2 + entry.phase;
      const ox = state.alcoveLightOrbit ? Math.sin(a) * 1.15 : 0;
      const oz = state.alcoveLightOrbit ? Math.cos(a) * 0.85 : 0;
      const pulse = state.alcoveLightOrbit ? 0.7 + 0.3 * Math.cos(a * 1.5) : 1.0;
      entry.light.localTransform.position.set(
        entry.basePos[0] + ox,
        entry.basePos[1],
        entry.basePos[2] + oz
      );
      entry.light.intensity = entry.baseIntensity * pulse;
      entry.light.updateMatrices();
    }
    for (const entry of z7MegaRectLights) {
      if (activePreset !== "white-mega-soft") {
        entry.light.intensity = 0;
        continue;
      }
      const a = motionSeconds * 1.85 + entry.phase;
      const ox = state.alcoveLightOrbit ? Math.sin(a) * 0.75 : 0;
      const oz = state.alcoveLightOrbit ? Math.cos(a) * 0.45 : 0;
      entry.light.localTransform.position.set(
        entry.basePos[0] + ox,
        entry.basePos[1],
        entry.basePos[2] + oz
      );
      entry.light.intensity = entry.baseIntensity;
      entry.light.updateMatrices();
    }
  }

  setLightPreset("sun-only");

  return {
    scene,
    meshCount,
    glassPanelsMeta,
    bounds: {
      min: [-74, -0.5, -36] as [number, number, number],
      max: [76, 6.0, 12] as [number, number, number]
    },
    getSunDir: () => sunDir,
    getPreset: () => activePreset,
    setSun,
    setLightPreset,
    updateDynamic
  };
}

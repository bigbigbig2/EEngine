/**
 * M5 Dedicated Proving Ground (`docs/modules/M5-atmosphere-media-glass-weather.md`).
 *
 * Covers the 4 static diagnostic poses + 2 60 FPS `preTaa` dynamic sequences:
 *   1. `glass-caustics-optical`     (x=0,   z=0)   : Biconvex optical lens, 60-deg prism, emerald wine goblet,
 *                                                    ruby sphere under focused spotlight next to 90-deg corner,
 *                                                    and `transmission = 0.25 / 0.50 / 0.85` frosted step slabs.
 *   2. `glass-thin-nested-interior` (x=36,  z=0)   : Enclosed gallery with thin-walled window (`thickness = 0`),
 *                                                    2-layer front-to-back nested glass vessels (clear outer + cobalt inner),
 *                                                    high-IOR crystal sphere refracting >40 deg off-screen onto indoor walls,
 *                                                    and optional `interior-fog` single-segment media mode.
 *   3. `weather-eave-puddle`        (x=-36, z=0)   : Half-covered cantilevered eave corridor + open basalt/metal plaza
 *                                                    testing `512^2 WorldWeatherClipmap` 0.000 eave penetration &
 *                                                    deferred `IOR = 1.333` water-film clearcoat + puddle reflections.
 *   4. `fog-crepuscular-indoor`     (x=0,   z=-38) : Split view: sunlit outdoor colonnade Froxel crepuscular rays (left)
 *                                                    + 100% sealed windowless dark indoor vault (right) for GI-ON & GI-OFF.
 *   5. `weather-24h-storm-cycle`    (60 FPS)       : 24h sunrise -> noon -> dusk -> moonlit night + clear -> thunderstorm
 *                                                    (with 3-frame lightning & auto-exposure guard) -> snowfall evolution.
 *   6. `glass-fog-corridor-sweep`   (60 FPS)       : Continuous camera glide across fogged gallery & nested/thick glass.
 */
import {
  Mesh,
  PointLight,
  Scene,
  SpotLight,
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

export type M5ViewId =
  | "glass-caustics-optical"
  | "glass-thin-nested-interior"
  | "weather-eave-puddle"
  | "fog-crepuscular-indoor"
  | "glass-fog-corridor-start"
  | "glass-fog-corridor-end";

export type M5LightPreset =
  | "optical-bench"
  | "optical-dispersion-beer"
  | "interior-optical"
  | "interior-fog"
  | "rain-eave"
  | "dry-eave"
  | "snow-eave"
  | "froxel-shafts"
  | "storm-cycle-start"
  | "zero-tax-off";

export interface M5ViewPose {
  readonly label: string;
  readonly position: Triple;
  readonly target: Triple;
  readonly defaultPreset: M5LightPreset;
}

export interface M5DynamicState {
  shutterAuto: boolean;
  movingBox: boolean;
  alcoveLightOrbit: boolean;
  specularRibbonSweep: boolean;
}

export const M5_VIEWS: Readonly<Record<M5ViewId, M5ViewPose>> = Object.freeze({
  "glass-caustics-optical": {
    label: "1. 光学透镜/棱镜/有色酒杯/局部聚光焦散 + 0.25/0.50/0.85 磨砂透射阶梯",
    position: [0.0, 1.65, 3.85],
    target: [0.15, 0.72, -1.35],
    defaultPreset: "optical-bench"
  },
  "glass-thin-nested-interior": {
    label: "2. 薄壁窗(thickness=0) + 双层前后嵌套玻璃 + 封闭室内屏外大折射角",
    position: [36.0, 1.52, 3.95],
    target: [36.0, 1.28, -1.65],
    defaultPreset: "interior-optical"
  },
  "weather-eave-puddle": {
    label: "3. 屋檐廊道/露天广场（512² WorldWeatherClipmap 零渗透 + IOR=1.333 水膜清漆）",
    position: [-36.2, 1.65, 5.2],
    target: [-36.0, 0.65, -3.6],
    defaultPreset: "rain-eave"
  },
  "fog-crepuscular-indoor": {
    label: "4. 室外格栅云隙丁达尔光束（左）+ 密闭无窗暗室走廊（右，GI-ON/OFF 零漏雾）",
    position: [0.0, 1.65, -31.8],
    target: [0.0, 1.55, -40.5],
    defaultPreset: "froxel-shafts"
  },
  "glass-fog-corridor-start": {
    label: "5A. 雾中玻璃与室内走廊连续穿梭起点",
    position: [35.35, 1.58, 4.35],
    target: [36.05, 1.26, -1.85],
    defaultPreset: "interior-fog"
  },
  "glass-fog-corridor-end": {
    label: "5B. 雾中玻璃与室内走廊连续穿梭终点",
    position: [36.65, 1.38, 2.45],
    target: [35.85, 1.22, -2.15],
    defaultPreset: "interior-fog"
  }
});

function makeConstantEnvTexture(halfValue: number): Texture {
  const sampler = Sampler2D.uint16(4, 16, 16);
  sampler.data.fill(halfValue);
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 2;
  return Texture.from(image);
}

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
  let rx = uy0 * fz - uz0 * fy;
  let ry = uz0 * fx - ux0 * fz;
  let rz = ux0 * fy - uy0 * fx;
  const rlen = Math.hypot(rx, ry, rz) || 1;
  rx /= rlen;
  ry /= rlen;
  rz /= rlen;
  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;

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
  node.localTransform.quaternion.set(qx, qy, qz, qw);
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
  return new Geometry(builder.toSourceGeometry({ sourceId: `m5:${name}` }));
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
  return new Geometry(builder.toSourceGeometry({ sourceId: `m5:${name}` }));
}

/**
 * Watertight biconvex optical lens whose optical axis is along +Z/-Z (standing upright facing camera/sun)
 * by scaling a smooth high-tessellation sphere along Z (`thickness = 2 * radiusZ`).
 */
function biconvexLensGeometry(name: string, apertureRadius: number, halfThicknessZ: number, segU = 64, segV = 32): Geometry {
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
      // Sphere parameterized with pole along +Z/-Z so lens rim is smooth in XY plane!
      const sx = sinP * Math.cos(theta);
      const sy = sinP * Math.sin(theta);
      const sz = cosP;
      P.push(sx * apertureRadius, sy * apertureRadius, sz * halfThicknessZ);
      // Exact outward normal of ellipsoid (x/R)^2 + (y/R)^2 + (z/T)^2 = 1 -> grad proportional to (sx/R, sy/R, sz/T)
      const gx = sx / Math.max(apertureRadius, 1e-5);
      const gy = sy / Math.max(apertureRadius, 1e-5);
      const gz = sz / Math.max(halfThicknessZ, 1e-5);
      const glen = Math.hypot(gx, gy, gz) || 1;
      N.push(gx / glen, gy / glen, gz / glen);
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
      // Check outward orientation: at phi=PI/2, u=0: pos=(R,0,0), b->+Y, c->-Z => (0,1,0)x(0,0,-1)=(-1,0,0), so flip (a,c,b)!
      if (v > 0) I.push(a, c, b);
      if (v < segV - 1) I.push(b, c, d);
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
  return new Geometry(builder.toSourceGeometry({ sourceId: `m5:${name}` }));
}

/** Watertight upright 60-degree equilateral optical triangular prism with smooth 8 mm polished corners in [-halfH, +halfH]. */
function triangularPrismGeometry(name: string, radiusXZ: number, heightY: number, twistRad = 0.35): Geometry {
  const halfH = heightY * 0.5;
  const bevelR = Math.min(0.008, radiusXZ * 0.04);
  const rIn = Math.max(0.04, radiusXZ - 2.0 * bevelR);
  const arcSteps = 5;
  const ring: { x: number; z: number; nx: number; nz: number }[] = [];
  for (let k = 0; k < 3; k++) {
    const aCorner = twistRad + (k * Math.PI * 2) / 3;
    const cx = Math.cos(aCorner) * rIn;
    const cz = Math.sin(aCorner) * rIn;
    const nPrev = aCorner - Math.PI / 3;
    const nNext = aCorner + Math.PI / 3;
    for (let s = 0; s <= arcSteps; s++) {
      const ang = nPrev + ((nNext - nPrev) * s) / arcSteps;
      const nx = Math.cos(ang);
      const nz = Math.sin(ang);
      ring.push({ x: cx + bevelR * nx, z: cz + bevelR * nz, nx, nz });
    }
  }
  const M = ring.length;
  const P: number[] = [];
  const N: number[] = [];
  const UV: number[] = [];
  const I: number[] = [];

  // Smooth continuous side mantle (shared vertices across rounded corners + exact planar normals on flat faces)
  for (let i = 0; i < M; i++) {
    const pt = ring[i]!;
    const u = i / M;
    P.push(pt.x, -halfH, pt.z, pt.x, halfH, pt.z);
    N.push(pt.nx, 0, pt.nz, pt.nx, 0, pt.nz);
    UV.push(u, 0, u, 1);
  }
  for (let i = 0; i < M; i++) {
    const j = (i + 1) % M;
    const b0 = i * 2;
    const t0 = b0 + 1;
    const b1 = j * 2;
    const t1 = b1 + 1;
    I.push(b0, t0, t1, b0, t1, b1);
  }

  // Flat optical top (+Y) and bottom (-Y) end caps
  const topCenter = P.length / 3;
  P.push(0, halfH, 0);
  N.push(0, 1, 0);
  UV.push(0.5, 0.5);
  for (let i = 0; i < M; i++) {
    const pt = ring[i]!;
    P.push(pt.x, halfH, pt.z);
    N.push(0, 1, 0);
    UV.push(0.5 + pt.x, 0.5 + pt.z);
  }
  for (let i = 0; i < M; i++) {
    const j = (i + 1) % M;
    I.push(topCenter, topCenter + 1 + j, topCenter + 1 + i);
  }

  const botCenter = P.length / 3;
  P.push(0, -halfH, 0);
  N.push(0, -1, 0);
  UV.push(0.5, 0.5);
  for (let i = 0; i < M; i++) {
    const pt = ring[i]!;
    P.push(pt.x, -halfH, pt.z);
    N.push(0, -1, 0);
    UV.push(0.5 + pt.x, 0.5 + pt.z);
  }
  for (let i = 0; i < M; i++) {
    const j = (i + 1) % M;
    I.push(botCenter, botCenter + 1 + i, botCenter + 1 + j);
  }

  const builder = new GeometryBuilder();
  builder.name = name;
  builder.index = Attribute.from(new Uint32Array(I), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(P), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(N), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(UV), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `m5:${name}` }));
}

/**
 * Watertight closed surface of revolution around Y axis from a profile `[(r0, y0), ..., (rM, yM)]`
 * starting at `r0 = 0` (top axis), tracing the boundary and returning to `rM = 0` (bottom or inner top axis),
 * with explicit outward normal orientation check on every ring segment.
 */
function latheClosedGeometry(name: string, profile: readonly (readonly [number, number])[], segU = 56): Geometry {
  const P: number[] = [];
  const N: number[] = [];
  const UV: number[] = [];
  const I: number[] = [];
  const segCount = profile.length - 1;
  if (segCount < 1) {
    throw new Error(`latheClosedGeometry(${name}) requires >= 2 profile points`);
  }

  // Per-segment 2D outward normal (-dy, dr) for clockwise traversal in (r >= 0, y).
  const segN: [number, number][] = [];
  for (let s = 0; s < segCount; s++) {
    const p0 = profile[s]!;
    const p1 = profile[s + 1]!;
    const dr = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const len = Math.hypot(dr, dy) || 1;
    segN.push([-dy / len, dr / len]);
  }

  // Split sharp corners (dot < 0.85) into separate rings so cylinder walls and flat caps
  // keep exact unbent optical normals while smooth curved bowls interpolate smoothly.
  const rings: { r: number; y: number; nr: number; ny: number; v: number; connectFromPrev: boolean }[] = [];
  for (let s = 0; s < segCount; s++) {
    const [r0, y0] = profile[s]!;
    const [r1, y1] = profile[s + 1]!;
    const nCur = segN[s]!;
    if (s === 0) {
      let nr0 = nCur[0];
      let ny0 = nCur[1];
      if (r0 <= 1e-6) {
        nr0 = 0;
        ny0 = ny0 >= 0 ? 1 : -1;
      }
      rings.push({ r: r0, y: y0, nr: nr0, ny: ny0, v: 0, connectFromPrev: false });
    } else {
      const nPrev = segN[s - 1]!;
      const dotPrev = nPrev[0] * nCur[0] + nPrev[1] * nCur[1];
      if (dotPrev < 0.85) {
        rings.push({ r: r0, y: y0, nr: nCur[0], ny: nCur[1], v: s / segCount, connectFromPrev: false });
      }
    }

    let nr1 = nCur[0];
    let ny1 = nCur[1];
    if (s + 1 < segCount) {
      const nNext = segN[s + 1]!;
      const dotNext = nCur[0] * nNext[0] + nCur[1] * nNext[1];
      if (dotNext >= 0.85) {
        const len = Math.hypot(nCur[0] + nNext[0], nCur[1] + nNext[1]) || 1;
        nr1 = (nCur[0] + nNext[0]) / len;
        ny1 = (nCur[1] + nNext[1]) / len;
      }
    }
    if (r1 <= 1e-6) {
      nr1 = 0;
      ny1 = ny1 >= 0 ? 1 : -1;
    }
    rings.push({ r: r1, y: y1, nr: nr1, ny: ny1, v: (s + 1) / segCount, connectFromPrev: true });
  }

  for (let i = 0; i < rings.length; i++) {
    const { r, y, nr, ny, v } = rings[i]!;
    for (let u = 0; u <= segU; u++) {
      const theta = (u / segU) * Math.PI * 2;
      const ct = Math.cos(theta);
      const st = Math.sin(theta);
      P.push(r * ct, y, r * st);
      N.push(nr * ct, ny, nr * st);
      UV.push(u / segU, v);
    }
  }

  const stride = segU + 1;
  for (let i = 1; i < rings.length; i++) {
    if (!rings[i]!.connectFromPrev) continue;
    const r0 = rings[i - 1]!.r;
    const r1 = rings[i]!.r;
    if (r0 <= 1e-6 && r1 <= 1e-6) continue;
    for (let u = 0; u < segU; u++) {
      const a = (i - 1) * stride + u;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      if (r0 > 1e-6) I.push(a, b, c);
      if (r1 > 1e-6) I.push(b, d, c);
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
  return new Geometry(builder.toSourceGeometry({ sourceId: `m5:${name}` }));
}

interface MatSpec {
  readonly color: Triple;
  readonly roughness?: number;
  readonly metallic?: number;
  readonly ior?: number;
  readonly transmission?: number;
  readonly thickness?: number;
  readonly attenuationColor?: Triple;
  readonly attenuationDistance?: number;
  readonly dispersion?: number;
  readonly clearcoat?: number;
  readonly clearcoatRoughness?: number;
  readonly coatIor?: number;
  readonly emissive?: Triple;
  readonly weatherResponse?: boolean;
}

export function createM5WeatherGlassScene() {
  const scene = new Scene();
  const neutralEnv = makeConstantEnvTexture(0x3c00);
  scene.lights.environment = neutralEnv;
  scene.physical_environment.setSource("physical");

  const geomCache = new Map<string, Geometry>();
  let meshCount = 0;
  let activePreset: M5LightPreset = "optical-bench";
  let sunDir: [number, number, number] = [0.38, 0.72, 0.58];

  function makeMat(name: string, spec: MatSpec): StandardMaterial {
    const m = new StandardMaterial();
    m.name = name;
    m.diffuse_color.set(spec.color[0], spec.color[1], spec.color[2], 1.0);
    m.roughness_factor = spec.roughness ?? 0.75;
    m.metallic_factor = spec.metallic ?? 0.0;
    m.ior_factor = spec.ior ?? 1.5;
    m.transmission_factor = spec.transmission ?? 0.0;
    m.thickness_factor = spec.thickness ?? 0.0;
    if (spec.attenuationColor) {
      m.attenuation_color.set(spec.attenuationColor[0], spec.attenuationColor[1], spec.attenuationColor[2], 1.0);
    }
    if (spec.attenuationDistance !== undefined) {
      m.attenuation_distance = spec.attenuationDistance;
    }
    if (spec.dispersion !== undefined && "dispersion_factor" in m) {
      (m as StandardMaterial & { dispersion_factor: number }).dispersion_factor = spec.dispersion;
    }
    if (spec.clearcoat !== undefined) m.clearcoat_factor = spec.clearcoat;
    if (spec.clearcoatRoughness !== undefined) m.clearcoat_roughness_factor = spec.clearcoatRoughness;
    if (spec.coatIor !== undefined) m.coat_ior_factor = spec.coatIor;
    if (spec.emissive) {
      m.emissive_factor.set(spec.emissive[0], spec.emissive[1], spec.emissive[2]);
    }
    if (spec.weatherResponse !== undefined) {
      m.weather_response = spec.weatherResponse;
    }
    return m;
  }

  function addMesh(name: string, geom: Geometry, pos: Triple, mat: StandardMaterial, castShadow = true): Mesh {
    const mesh = Mesh.from(geom, mat);
    mesh.name = name;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    mesh.localTransform.position.set(pos[0], pos[1], pos[2]);
    mesh.updateMatrices();
    scene.add(mesh);
    meshCount++;
    return mesh;
  }

  function addBox(name: string, pos: Triple, size: Triple, mat: StandardMaterial, castShadow = true): Mesh {
    const key = `box:${size[0].toFixed(4)}:${size[1].toFixed(4)}:${size[2].toFixed(4)}`;
    let geom = geomCache.get(key);
    if (!geom) {
      geom = boxGeometry(key, size[0], size[1], size[2]);
      geomCache.set(key, geom);
    }
    return addMesh(name, geom, pos, mat, castShadow);
  }

  function addSphere(name: string, pos: Triple, r: number, mat: StandardMaterial, castShadow = true): Mesh {
    const key = `sph:${r.toFixed(4)}:40:20`;
    let geom = geomCache.get(key);
    if (!geom) {
      geom = sphereGeometry(key, r, 40, 20);
      geomCache.set(key, geom);
    }
    return addMesh(name, geom, pos, mat, castShadow);
  }

  const matMatteFloor = makeMat("M5_NeutralFloor", { color: [0.76, 0.75, 0.73], roughness: 0.84, weatherResponse: false });
  const matMatteWall = makeMat("M5_NeutralWall", { color: [0.74, 0.73, 0.71], roughness: 0.86, weatherResponse: false });
  const matCrimson = makeMat("M5_CrimsonBar", { color: [0.80, 0.18, 0.14], roughness: 0.72, weatherResponse: false });
  const matCobalt = makeMat("M5_CobaltBar", { color: [0.15, 0.38, 0.78], roughness: 0.72, weatherResponse: false });
  const matGold = makeMat("M5_GoldBar", { color: [0.84, 0.64, 0.18], roughness: 0.68, weatherResponse: false });
  const matCharcoal = makeMat("M5_CharcoalBar", { color: [0.14, 0.15, 0.17], roughness: 0.82, weatherResponse: false });
  const matIvory = makeMat("M5_IvoryBar", { color: [0.90, 0.89, 0.86], roughness: 0.78, weatherResponse: false });

  let matRefOpticalLens!: StandardMaterial;
  let matRefFlintPrism!: StandardMaterial;
  let matRefEmeraldGlass!: StandardMaterial;
  let matRefAmberCrystal!: StandardMaterial;
  let matRefInnerCobalt!: StandardMaterial;

  // =========================================================================
  // ZONE 1: `glass-caustics-optical` (x = 0, z = 0)
  // =========================================================================
  {
    addBox("Z1_Floor", [0, -0.4, -0.2], [12.4, 0.8, 12.8], matMatteFloor);
    addBox("Z1_BackWall", [0, 2.0, -4.325], [12.4, 4.4, 1.8], matMatteWall);
    // 90-degree vertical corner wall on the right (inner -X plane at x = 2.275, top at y = 5.05, extended to z = +5.8
    // so the diagonal sun shadow cleanly shades prism/goblet/amber on the right without leaking around the +Z front edge)
    addBox("Z1_RightCornerWall", [3.8375, 2.425, 0.9], [3.125, 5.25, 9.8], matMatteWall);
    addBox("Z1_RightOuterFill", [5.2, 2.0, 3.8], [1.4, 4.4, 3.2], matMatteWall);
    addBox("Z1_LeftOuterWall", [-5.4, 2.0, -0.2], [1.6, 4.4, 12.8], matMatteWall);
    addBox("Z1_FrontLowCurb", [0, 0.45, 5.6], [12.4, 1.1, 1.2], matMatteWall);

    // High-contrast vertical calibration plaques mounted flush onto the back wall (embedded 5 mm, protruding 10 mm, zero air gap)
    const barPalette = [matCrimson, matIvory, matCobalt, matIvory, matGold, matCharcoal, matIvory, matCrimson, matCobalt, matIvory, matGold];
    for (let i = 0; i < barPalette.length; i++) {
      const bx = -3.2 + i * 0.54;
      addBox(`Z1_BackBar_${i}`, [bx, 1.35, -3.4225], [0.34, 2.5, 0.015], barPalette[i]!);
    }

    // 1A. Thick Biconvex Optical Lens on slim dark pedestal (fully in direct 0.53 deg sunlight, solar caustic on open floor!)
    addBox("Z1_LensStem", [-0.92, 0.24, -0.55], [0.09, 0.48, 0.09], matCharcoal);
    const matOpticalLens = makeMat("M5_ClearOpticalLens", {
      color: [0.98, 0.99, 1.0],
      roughness: 0.004,
      ior: 1.52,
      transmission: 1.0,
      thickness: 0.28,
      dispersion: 0.0,
      weatherResponse: false
    });
    matRefOpticalLens = matOpticalLens;
    addMesh(
      "Z1_BiconvexLens",
      biconvexLensGeometry("Z1_BiconvexLens", 0.38, 0.15, 44, 22),
      [-0.92, 0.86, -0.55],
      matOpticalLens
    );

    // 1B. 60-degree Triangular Optical Prism (dispersive flint glass)
    const matFlintPrism = makeMat("M5_FlintPrism", {
      color: [0.97, 0.98, 1.0],
      roughness: 0.004,
      ior: 1.60,
      transmission: 1.0,
      thickness: 0.34,
      dispersion: 0.0,
      weatherResponse: false
    });
    matRefFlintPrism = matFlintPrism;
    addMesh(
      "Z1_TriangularPrism",
      triangularPrismGeometry("Z1_TriangularPrism", 0.34, 1.02, 0.42),
      [0.04, 0.5115, -0.45],
      matFlintPrism
    );

    // 1C. Tinted Emerald Crystal Wine Goblet (watertight 2-interface revolved bowl + stem + foot)
    const gobletProfile: readonly (readonly [number, number])[] = [
      [0.0, 0.96],
      [0.27, 0.96],
      [0.26, 0.70],
      [0.15, 0.50],
      [0.052, 0.42],
      [0.048, 0.08],
      [0.21, 0.04],
      [0.22, 0.0],
      [0.0, 0.0]
    ];
    const matEmeraldGlass = makeMat("M5_EmeraldGoblet", {
      color: [0.34, 0.88, 0.56],
      roughness: 0.006,
      ior: 1.51,
      transmission: 1.0,
      thickness: 0.14,
      attenuationColor: [0.22, 0.82, 0.45],
      attenuationDistance: Number.POSITIVE_INFINITY,
      weatherResponse: false
    });
    matRefEmeraldGlass = matEmeraldGlass;
    addMesh(
      "Z1_EmeraldGoblet",
      latheClosedGeometry("Z1_EmeraldGoblet", gobletProfile, 40),
      [0.84, 0.0015, -0.45],
      matEmeraldGlass
    );

    // 1D. Amber/Ruby Crystal Sphere near 90-degree corner illuminated by focused SpotLight
    addBox("Z1_RubyPedestal", [1.68, 0.14, -0.75], [0.22, 0.28, 0.22], matCharcoal);
    const matAmberCrystal = makeMat("M5_AmberCrystal", {
      color: [0.96, 0.52, 0.24],
      roughness: 0.005,
      ior: 1.56,
      transmission: 1.0,
      thickness: 0.56,
      attenuationColor: [0.95, 0.42, 0.16],
      attenuationDistance: Number.POSITIVE_INFINITY,
      weatherResponse: false
    });
    matRefAmberCrystal = matAmberCrystal;
    addSphere("Z1_AmberSphere", [1.68, 0.581, -0.75], 0.30, matAmberCrystal);

    // 1E. Partial-Transmission Step Slabs (`transmission = 0.25 / 0.50 / 0.85`) cleanly staggered on the left
    const partialStops: readonly { tr: number; rough: number; x: number }[] = [
      { tr: 0.25, rough: 0.04, x: -2.65 },
      { tr: 0.50, rough: 0.03, x: -2.18 },
      { tr: 0.85, rough: 0.02, x: -1.72 }
    ];
    for (const st of partialStops) {
      const m = makeMat(`M5_PartialTrans_${Math.round(st.tr * 100)}`, {
        color: [0.86, 0.90, 0.94],
        roughness: st.rough,
        ior: 1.49,
        transmission: st.tr,
        thickness: 0.045,
        weatherResponse: false
      });
      addBox(`Z1_PartialSlab_${Math.round(st.tr * 100)}`, [st.x, 0.58, -1.05], [0.40, 1.12, 0.048], m);
    }
  }

  const opticalBenchSpot = new SpotLight();
  opticalBenchSpot.name = "Z1_CausticSpotLight";
  opticalBenchSpot.color.set(1.0, 0.92, 0.78, 1.0);
  opticalBenchSpot.intensity = 72;
  opticalBenchSpot.distance = 0;
  opticalBenchSpot.angle = 0.72;
  opticalBenchSpot.penumbra = 0.45;
  opticalBenchSpot.radius = 0.22;
  opticalBenchSpot.casts_shadow = true;
  opticalBenchSpot.localTransform.position.set(0.85, 2.75, 0.55);
  orientForward(opticalBenchSpot, [0.80 - 0.85, 0.45 - 2.75, -0.55 - 0.55], [0, 1, 0]);
  opticalBenchSpot.updateMatrices();
  scene.add(opticalBenchSpot);

  // =========================================================================
  // ZONE 2: `glass-thin-nested-interior` (x = 36, z = 0)
  // Enclosed architectural room: zero direct lateral/back view of outdoor sky!
  // =========================================================================
  const z2x = 36.0;
  {
    const matTerracotta = makeMat("M5_InteriorTerracotta", { color: [0.78, 0.28, 0.18], roughness: 0.80, weatherResponse: false });
    const matOchre = makeMat("M5_InteriorOchre", { color: [0.82, 0.64, 0.24], roughness: 0.78, weatherResponse: false });
    const matWarmCeil = makeMat("M5_InteriorCeiling", { color: [0.80, 0.78, 0.74], roughness: 0.88, weatherResponse: false });

    addBox("Z2_Floor", [z2x, -0.6, 0.0], [14.0, 1.2, 15.2], matMatteFloor);
    addBox("Z2_BackWall", [z2x, 2.4, -6.4], [14.0, 5.4, 1.6], matMatteWall);
    addBox("Z2_FrontWallBehindCam", [z2x, 2.4, 6.6], [14.0, 5.4, 1.6], matMatteWall);
    addBox("Z2_LeftTerracottaWall", [z2x - 6.0, 2.4, 0.0], [1.6, 5.4, 15.2], matTerracotta);
    addBox("Z2_RightOchreWall", [z2x + 6.0, 2.4, 0.0], [1.6, 5.4, 15.2], matOchre);
    // Solid sealed gallery ceiling (100% indoor sky_open == false while outdoor physical sky remains active outside!)
    addBox("Z2_Ceiling", [z2x, 5.3, 0.0], [14.0, 1.2, 15.2], matWarmCeil);

    // High-contrast vertical ruler plaques mounted flush on back & side walls (embedded 5 mm, protruding 10 mm, zero air gap)
    for (let i = 0; i < 11; i++) {
      const bx = z2x - 3.5 + i * 0.70;
      const barMat = i % 3 === 0 ? matCrimson : i % 3 === 1 ? matIvory : matCharcoal;
      addBox(`Z2_BackRuler_${i}`, [bx, 1.55, -5.5975], [0.42, 2.9, 0.015], barMat);
    }
    for (let k = 0; k < 4; k++) {
      const bz = -3.6 + k * 1.8;
      addBox(`Z2_LeftStripe_${k}`, [z2x - 5.1975, 1.6, bz], [0.015, 2.8, 0.75], k % 2 === 0 ? matIvory : matCrimson);
      addBox(`Z2_RightStripe_${k}`, [z2x + 5.1975, 1.6, bz], [0.015, 2.8, 0.75], k % 2 === 0 ? matIvory : matGold);
    }

    // 2A. Left: Thin-walled architectural glass window (`thickness = 0`, 3 mm sheet; castShadow = true so Cycles does not
    // double-count NEE + D-T-L direct light behind the pane and EEngine applies thin-glass Fresnel shadow transmittance)
    addBox("Z2_WindowFrameBottom", [z2x - 1.55, 0.25, -0.75], [1.25, 0.5, 0.12], matCharcoal);
    addBox("Z2_WindowFrameLeft", [z2x - 2.15, 1.25, -0.75], [0.08, 1.6, 0.12], matCharcoal);
    addBox("Z2_WindowFrameRight", [z2x - 0.95, 1.25, -0.75], [0.08, 1.6, 0.12], matCharcoal);
    addBox("Z2_WindowFrameTop", [z2x - 1.55, 2.05, -0.75], [1.28, 0.08, 0.12], matCharcoal);
    const matThinWindow = makeMat("M5_ThinWindowGlass", {
      color: [0.97, 0.99, 0.98],
      roughness: 0.004,
      ior: 1.50,
      transmission: 1.0,
      thickness: 0.0, // Explicit thin-walled architectural glass!
      weatherResponse: false
    });
    addBox("Z2_ThinWindowPane", [z2x - 1.55, 1.26, -0.75], [1.12, 1.52, 0.003], matThinWindow, true);

    // 2B. Center: Two-layer front-to-back nested glass vessels (clear outer carafe cylinder + cobalt inner bottle/sphere)
    addBox("Z2_NestedPedestal", [z2x, 0.25, -0.56], [0.88, 0.50, 0.88], matCharcoal);
    const outerVesselProfile: readonly (readonly [number, number])[] = [
      [0.0, 1.18],
      [0.40, 1.18],
      [0.40, 0.0],
      [0.0, 0.0]
    ];
    const matOuterClear = makeMat("M5_NestedOuterGlass", {
      color: [0.98, 0.99, 1.0],
      roughness: 0.004,
      ior: 1.49,
      transmission: 1.0,
      thickness: 0.16,
      weatherResponse: false
    });
    const matInnerCobalt = makeMat("M5_NestedInnerCobaltGlass", {
      color: [0.22, 0.56, 0.96],
      roughness: 0.005,
      ior: 1.54,
      transmission: 1.0,
      thickness: 0.44,
      attenuationColor: [0.18, 0.48, 0.95],
      attenuationDistance: Number.POSITIVE_INFINITY,
      weatherResponse: false
    });
    matRefInnerCobalt = matInnerCobalt;
    // Place outer clear glass vessel in front (z = -0.58) and inner cobalt glass sphere directly behind it (z = -1.16)
    // so camera rays pass strictly front-to-back through 4 dielectric interfaces (air->outer->air->inner->air)
    // with clean non-overlapping closed volumes in both EEngine and Cycles!
    addMesh(
      "Z2_NestedFrontOuterVessel",
      latheClosedGeometry("Z2_NestedFrontOuterVessel", outerVesselProfile, 40),
      [z2x, 0.5015, -0.56],
      matOuterClear
    );
    addBox("Z2_InnerPedestal", [z2x, 0.35, -1.45], [0.36, 0.70, 0.36], matCharcoal);
    addSphere("Z2_NestedBackInnerCobalt", [z2x, 1.05, -1.45], 0.32, matInnerCobalt);

    // 2C. Right: High-IOR Thick Crystal Sphere (`IOR = 1.62`) refracting wide angles (>42 deg) off-screen onto indoor side walls!
    addBox("Z2_OffscreenPedestal", [z2x + 1.55, 0.32, -0.55], [0.48, 0.64, 0.48], matCharcoal);
    const matHighIorCrystal = makeMat("M5_HighIorInteriorCrystal", {
      color: [0.98, 0.98, 0.99],
      roughness: 0.004,
      ior: 1.62,
      transmission: 1.0,
      thickness: 0.88,
      weatherResponse: false
    });
    addSphere("Z2_OffscreenCrystalSphere", [z2x + 1.55, 1.12, -0.55], 0.46, matHighIorCrystal);
  }

  const interiorWarmLight = new PointLight();
  interiorWarmLight.name = "Z2_InteriorFillLight";
  interiorWarmLight.color.set(1.0, 0.92, 0.80, 1.0);
  interiorWarmLight.intensity = 42;
  interiorWarmLight.distance = 0;
  interiorWarmLight.radius = 0.28;
  interiorWarmLight.casts_shadow = true;
  interiorWarmLight.localTransform.position.set(z2x, 3.8, 1.2);
  interiorWarmLight.updateMatrices();
  scene.add(interiorWarmLight);

  // =========================================================================
  // ZONE 3: `weather-eave-puddle` (x = -36, z = 0)
  // Half-covered eave overhang (x < -36.2) + open outdoor stone/metal plaza (x > -36.2)
  // =========================================================================
  const z3x = -36.0;
  {
    const matPorousBasalt = makeMat("M5_PorousBasaltPlaza", {
      color: [0.34, 0.35, 0.37],
      roughness: 0.68,
      metallic: 0.0,
      weatherResponse: true
    });
    const matBrushedCopper = makeMat("M5_BrushedCopperTrim", {
      color: [0.88, 0.56, 0.38],
      roughness: 0.24,
      metallic: 1.0,
      weatherResponse: true
    });
    const matExemptStone = makeMat("M5_ExemptReferenceStone", {
      color: [0.34, 0.35, 0.37],
      roughness: 0.68,
      metallic: 0.0,
      weatherResponse: false
    });
    const matPavilionRoof = makeMat("M5_PavilionRoof", {
      color: [0.58, 0.55, 0.52],
      roughness: 0.76,
      weatherResponse: true
    });

    // Continuous plaza floor spanning from sheltered corridor (x = -43) to open plaza (x = -27.2)
    addBox("Z3_PlazaFloor", [z3x + 0.9, -0.2, -2.3], [15.8, 0.4, 17.6], matPorousBasalt);
    // Low architectural courtyard perimeter parapets (matching basalt plaza masonry) hiding y < 0 void & distant Zone 1
    addBox("Z3_CourtyardBackParapet", [z3x + 0.9, 1.0, -10.85], [16.2, 2.0, 0.5], matPorousBasalt);
    addBox("Z3_CourtyardRightParapet", [z3x + 8.65, 1.35, -2.3], [0.5, 2.7, 17.6], matPorousBasalt);
    // Brushed metallic trim strip crossing directly under and out of the roof eave line (x = -36.2)
    addBox("Z3_CopperCrossStrip", [z3x, 0.015, -1.8], [8.0, 0.03, 0.65], matBrushedCopper);
    // Weather-exempt control slab out in the open plaza
    addBox("Z3_ExemptControlSlab", [z3x + 3.2, 0.03, -0.8], [1.1, 0.06, 1.1], matExemptStone);

    // Cantilevered solid roof overhang sheltering x in [-43.0, -36.2], z in [-8.5, +5.5]
    addBox("Z3_PavilionBackWall", [z3x - 5.8, 1.9, -1.5], [0.45, 3.8, 14.0], matPavilionRoof);
    addBox("Z3_CantileverRoof", [z3x - 3.6, 3.75, -1.5], [6.8, 0.35, 14.0], matPavilionRoof);
    for (let p = 0; p < 4; p++) {
      const pz = -6.0 + p * 3.2;
      addBox(`Z3_EaveColumn_${p}`, [z3x - 0.55, 1.8, pz], [0.36, 3.6, 0.36], matPavilionRoof);
    }

    // Distant colorful sunlit arches reflected in the wet plaza & puddles (`refl_hit_light` coupling!)
    const archCols = [matCrimson, matGold, matCobalt, matIvory];
    for (let a = 0; a < 4; a++) {
      const ax = z3x - 2.2 + a * 2.1;
      addBox(`Z3_DistantPillar_${a}`, [ax, 1.85, -8.2], [0.85, 3.7, 0.55], archCols[a]!);
    }
  }

  // =========================================================================
  // ZONE 4: `fog-crepuscular-indoor` (x = 0, z = -38)
  // Left (x < -0.15): Sunlit slatted colonnade casting 3D Froxel crepuscular rays
  // Right (x > +0.15): 100% sealed windowless dark indoor vault (GI-ON & GI-OFF 0 fog leak!)
  // =========================================================================
  const z4z = -38.0;
  {
    const matVaultDark = makeMat("M5_SealedVaultWall", {
      color: [0.18, 0.18, 0.20],
      roughness: 0.88,
      weatherResponse: false
    });
    const matColonnadeStone = makeMat("M5_ColonnadeStone", {
      color: [0.68, 0.65, 0.60],
      roughness: 0.80,
      weatherResponse: false
    });

    // Shared floor
    addBox("Z4_OutdoorFloor", [-3.2, -0.2, z4z], [6.4, 0.4, 16.0], matColonnadeStone);
    addBox("Z4_SealedIndoorFloor", [3.0, -0.2, z4z], [6.0, 0.4, 16.0], matVaultDark);

    // Light-tight center partition wall right down x = 0 (z in [-30.0, -46.0])
    addBox("Z4_CenterLightTightWall", [0.0, 2.4, z4z], [0.34, 5.2, 16.0], matVaultDark);

    // Right side: 100% sealed windowless dark indoor corridor enclosing right half of camera!
    // Camera is at (0.0, 1.65, -31.8) — wait: so right half of screen sees into the corridor if front aperture
    // has a recessed dark vestibule or if camera sits at x=0 looking down z=-40.5 while the right corridor has
    // a deep dark interior from z=-30.5 to z=-46.0 with a solid ceiling, right outer wall, back wall, AND front wall behind z=-30.5!
    addBox("Z4_SealedRightWall", [5.8, 2.4, z4z], [0.4, 5.2, 16.0], matVaultDark);
    addBox("Z4_SealedCeiling", [2.9, 4.8, z4z], [6.2, 0.45, 16.0], matVaultDark);
    addBox("Z4_SealedBackWall", [2.9, 2.4, z4z - 7.8], [6.2, 5.2, 0.45], matVaultDark);
    addBox("Z4_SealedFrontCap", [2.9, 2.4, z4z + 7.8], [6.2, 5.2, 0.45], matVaultDark);
    // Internal baffle at z = -34.2 with viewing aperture on the right so zero outdoor sky/sun can enter the deep vault [z = -35..-45]!
    addBox("Z4_VaultUpperLintels", [2.9, 3.85, -33.6], [5.6, 1.8, 0.4], matVaultDark);

    // Left side: Sunlit outdoor colonnade pillars + overhead roof slats creating volumetric Tyndall shafts
    addBox("Z4_OutdoorLeftWall", [-6.2, 2.2, z4z], [0.4, 4.8, 16.0], matColonnadeStone);
    addBox("Z4_OutdoorBackWall", [-3.1, 2.2, z4z - 7.8], [6.4, 4.8, 0.4], matColonnadeStone);
    for (let s = 0; s < 6; s++) {
      const sz = -33.5 - s * 2.0;
      addBox(`Z4_ShaftRoofBeam_${s}`, [-3.1, 4.35, sz], [6.2, 0.45, 1.05], matColonnadeStone);
      addBox(`Z4_ColonnadePillar_${s}`, [-5.2, 2.1, sz], [0.55, 4.2, 0.55], matColonnadeStone);
    }
  }

  // Exterior local point light placed OUTSIDE the sealed vault's right wall (x = 6.9)
  // to verify GI-OFF local-light occlusion prevents wall-fog leaks!
  const exteriorWallTestLight = new PointLight();
  exteriorWallTestLight.name = "Z4_ExteriorWallLeakTestLight";
  exteriorWallTestLight.color.set(1.0, 0.55, 0.18, 1.0);
  exteriorWallTestLight.intensity = 0;
  exteriorWallTestLight.distance = 0;
  exteriorWallTestLight.radius = 0.15;
  exteriorWallTestLight.casts_shadow = true;
  exteriorWallTestLight.localTransform.position.set(6.85, 2.0, -39.5);
  exteriorWallTestLight.updateMatrices();
  scene.add(exteriorWallTestLight);

  function setSun(elevationDeg: number, azimuthDeg: number, intensity = 3.2): void {
    const e = (elevationDeg * Math.PI) / 180;
    const a = (azimuthDeg * Math.PI) / 180;
    sunDir = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
    scene.physical_environment.setSolarEnabled(intensity > 0.001 && elevationDeg > -6);
    scene.physical_environment.setSun(sunDir, [1.474 * intensity, 1.8504 * intensity, 1.91198 * intensity]);
  }

  function applyCleanDryOptical(): void {
    scene.weather.disable();
    scene.volumetrics.configureHeight({ enabled: false, froxelEnabled: false });
    scene.physical_environment.weather.configure({ enabled: false });
    scene.physical_environment.setSource("physical");
    scene.physical_environment.setSkyIblScale(1.0);
  }

  function setLightPreset(preset: string): void {
    const p: M5LightPreset =
      preset === "optical-dispersion-beer" ||
      preset === "interior-optical" ||
      preset === "interior-fog" ||
      preset === "rain-eave" ||
      preset === "dry-eave" ||
      preset === "snow-eave" ||
      preset === "froxel-shafts" ||
      preset === "storm-cycle-start" ||
      preset === "zero-tax-off"
        ? preset
        : "optical-bench";
    activePreset = p;

    const enableBeerDispersion = p === "optical-dispersion-beer";
    matRefOpticalLens.dispersion_factor = enableBeerDispersion ? 0.35 : 0.0;
    matRefFlintPrism.dispersion_factor = enableBeerDispersion ? 0.55 : 0.0;
    matRefEmeraldGlass.attenuation_distance = enableBeerDispersion ? 0.18 : Number.POSITIVE_INFINITY;
    matRefAmberCrystal.attenuation_distance = enableBeerDispersion ? 0.32 : Number.POSITIVE_INFINITY;
    matRefInnerCobalt.attenuation_distance = enableBeerDispersion ? 0.25 : Number.POSITIVE_INFINITY;

    opticalBenchSpot.intensity = p === "optical-bench" || p === "optical-dispersion-beer" ? 72 : 0;
    opticalBenchSpot.updateMatrices();
    interiorWarmLight.intensity = p === "interior-optical" || p === "interior-fog" ? 42 : 0;
    interiorWarmLight.updateMatrices();
    exteriorWallTestLight.intensity = p === "froxel-shafts" ? 65 : 0;
    exteriorWallTestLight.updateMatrices();

    if (p === "optical-bench" || p === "optical-dispersion-beer") {
      applyCleanDryOptical();
      setSun(46, 39, 3.4);
    } else if (p === "interior-optical") {
      applyCleanDryOptical();
      setSun(52, 16, 3.4);
    } else if (p === "interior-fog") {
      applyCleanDryOptical();
      setSun(48, 18, 3.4);
      scene.volumetrics.configureHeight({
        enabled: true,
        froxelEnabled: true,
        froxelQuality: "balanced",
        scattering: [0.036, 0.037, 0.038],
        extinction: [0.038, 0.038, 0.038],
        baseHeight: -1.0,
        heightFalloff: 0.06,
        maxDistance: 120,
        froxelMaxDistance: 80,
        noiseStrength: 0.0,
        g: 0.62,
        shadows: true,
        localLighting: true
      });
    } else if (p === "rain-eave") {
      scene.physical_environment.setSource("physical");
      scene.weather.setAstronomy({ northAzimuthDeg: 180 });
      scene.weather.configure({
        cloudsEnabled: true,
        fogEnabled: true,
        froxelEnabled: true,
        precipitationEnabled: true,
        surfaceWeatherEnabled: true,
        lightningEnabled: true
      });
      scene.weather.setPreset("storm", { syncTimeOfDay: false });
      scene.weather.setTimeOfDay(15.2);
      scene.weather.setInertiaState({ wetness: 0.92, puddleLevel: 0.82, snowAccumulation: 0.0 });
      scene.weather.update(1 / 60);
    } else if (p === "dry-eave") {
      applyCleanDryOptical();
      setSun(36, 42, 3.2);
    } else if (p === "snow-eave") {
      scene.physical_environment.setSource("physical");
      scene.weather.setAstronomy({ northAzimuthDeg: 180 });
      scene.weather.configure({
        cloudsEnabled: true,
        fogEnabled: true,
        froxelEnabled: true,
        precipitationEnabled: true,
        surfaceWeatherEnabled: true,
        lightningEnabled: true
      });
      scene.weather.setPreset("snowfall", { syncTimeOfDay: false });
      scene.weather.setTimeOfDay(14.0);
      scene.weather.setInertiaState({ wetness: 0.0, puddleLevel: 0.0, snowAccumulation: 0.88 });
      scene.weather.update(1 / 60);
    } else if (p === "froxel-shafts") {
      applyCleanDryOptical();
      setSun(34, -52, 4.2);
      scene.physical_environment.weather.configure({
        enabled: true,
        coverage: 0.46,
        cloudType: 0.62,
        quality: "balanced"
      });
      scene.volumetrics.configureHeight({
        enabled: true,
        froxelEnabled: true,
        froxelQuality: "balanced",
        scattering: [0.043, 0.044, 0.045],
        extinction: [0.045, 0.045, 0.045],
        baseHeight: -1.0,
        heightFalloff: 0.08,
        maxDistance: 140,
        froxelMaxDistance: 96,
        g: 0.68,
        shadows: true,
        localLighting: true
      });
    } else if (p === "storm-cycle-start") {
      scene.physical_environment.setSource("physical");
      // Face the Zone 3 courtyard south-southeast so morning sunlight enters from front-left-above,
      // casting moving eave/pillar shadows across sunlit plaza & parapet without backlit dark pockets.
      scene.weather.setAstronomy({ northAzimuthDeg: 288 });
      scene.weather.setPreset("clear", { syncTimeOfDay: false });
      // Mid-morning cloudless Hillaire atmosphere (tod = 9.4 -> smooth daylight 0-frame IBL & sun sweep matching Cycles)
      // before transitioning into afternoon storm clouds, rain & snowfall for tSeconds >= 0.8.
      scene.weather.configure({
        cloudsEnabled: false,
        fogEnabled: false,
        froxelEnabled: false,
        precipitationEnabled: false,
        surfaceWeatherEnabled: false,
        lightningEnabled: false
      });
      scene.weather.setTimeOfDay(9.4);
      scene.weather.setInertiaState({ wetness: 0.0, puddleLevel: 0.0, snowAccumulation: 0.0 });
      scene.weather.update(1 / 60);
    } else if (p === "zero-tax-off") {
      // Strictly 0 clouds, 0 fog, 0 precipitation, 0 weather clipmap; combine with hiding glass or view away
      applyCleanDryOptical();
      setSun(42, 30, 3.0);
    }
  }

  function updateDynamic(tSeconds: number, dyn: M5DynamicState): void {
    if (!dyn.shutterAuto && !dyn.movingBox && !dyn.alcoveLightOrbit && !dyn.specularRibbonSweep) {
      return;
    }
    if (dyn.shutterAuto) {
      // 24h clear mid-morning -> noon -> thunderstorm afternoon -> dusk -> snowfall night sweep
      const tod =
        tSeconds < 0.8
          ? (9.4 + tSeconds * 1.4) % 24.0
          : (10.52 + (tSeconds - 0.8) * 4.5) % 24.0;
      if (!scene.weather.enabled) {
        scene.weather.setPreset("clear", { syncTimeOfDay: false });
      }
      scene.weather.setTimeOfDay(tod);
      const wSnap = scene.weather.snapshot();
      if (tSeconds < 0.8) {
        if (wSnap.controls.cloudsEnabled || wSnap.controls.fogEnabled) {
          scene.weather.configure({
            cloudsEnabled: false,
            fogEnabled: false,
            froxelEnabled: false,
            precipitationEnabled: false,
            surfaceWeatherEnabled: false,
            lightningEnabled: false
          });
        }
        if (wSnap.preset !== "clear" && (!wSnap.transition.active || wSnap.transition.to !== "clear")) {
          scene.weather.transitionTo("clear", 0.6, { syncTimeOfDay: false });
        }
      } else if (tSeconds < 2.4) {
        if (!wSnap.controls.cloudsEnabled) {
          scene.weather.configure({
            cloudsEnabled: true,
            fogEnabled: true,
            froxelEnabled: true,
            precipitationEnabled: true,
            surfaceWeatherEnabled: true,
            lightningEnabled: true
          });
        }
        if (wSnap.preset !== "storm" && (!wSnap.transition.active || wSnap.transition.to !== "storm")) {
          scene.weather.transitionTo("storm", 0.6, { syncTimeOfDay: false });
        }
        // Trigger a deterministic 3-frame lightning pulse at t ~= 1.25 s
        if (tSeconds >= 1.25 && tSeconds < 1.25 + 1 / 55) {
          scene.weather.triggerLightning({ peakIntensity: 1.0 });
        }
      } else {
        if (!wSnap.controls.cloudsEnabled) {
          scene.weather.configure({
            cloudsEnabled: true,
            fogEnabled: true,
            froxelEnabled: true,
            precipitationEnabled: true,
            surfaceWeatherEnabled: true,
            lightningEnabled: true
          });
        }
        if (wSnap.preset !== "snowfall" && (!wSnap.transition.active || wSnap.transition.to !== "snowfall")) {
          scene.weather.transitionTo("snowfall", 0.8, { syncTimeOfDay: false });
        }
      }
      scene.weather.update(1 / 60);
    }
  }

  setLightPreset("optical-bench");

  return {
    scene,
    meshCount,
    bounds: Object.freeze({ min: [-44, -1, -47] as const, max: [43, 6, 8] as const }),
    getSunDir: (): Triple => [...sunDir],
    getPreset: () => activePreset,
    setSun,
    setLightPreset,
    updateDynamic
  };
}

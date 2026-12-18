/**
 * M1-M4 Integrated Complex Dynamic Proving Ground ("Grand Sunlit Atelier & Kinetic Gallery").
 *
 * Exercises M1 + M2 + M3 + M4 simultaneously at full AAA architectural & material complexity,
 * strictly skipping M5 (clouds/fog/refractive glass/caustics/weather) and M6 (TSR/translucency):
 *   - M1 (Surface/Geometry/VT/SW-OMM): 2K VT-class & 512px resident procedural stone/terrazzo/wood/brushed-metal
 *     albedo+normal+ORM maps, Specular AA aperiodic micro-normal limestone, full OpenPBR 1.1 closures
 *     (EON rough plaster, F82-Tint bronze, Thin-Film iridescent sphere, Dual-Lobe Clearcoat crimson arch,
 *     Velvet Fuzz drapery plinth, Anisotropic brushed brass), and N=3 SW-OMM alpha-cutout botanical lattice screens.
 *   - M2 (Direct Lighting & Shadows): Golden-hour oblique sunlight (VSM + CWBVH-8 contact shadows through
 *     overhead louvers & SW-OMM lattice) + 18 local lights (4 RectAreaLights, 6 SpotLights, 8 PointLights)
 *     driving MegaLightsV2 + LocalVSM + GiLightGrid simultaneously, plus 2.5 cm thin partition anti-leakage.
 *   - M3 (Multi-Bounce GI & 32-bit VBAO): Deep shadowed crimson & cobalt architectural alcoves fed by sunlit
 *     floor bounce, tight 32-bit VBAO fluted-column/step/bench crevices, and 0-lag dynamic skylight shutter bounce.
 *   - M4 (Hybrid Reflections & Textured HitLight): Full-roughness textured marble/terrazzo/slate/travertine floor
 *     (r = 0.03..0.65), opposing gallery mirrors & tall off-screen sunlit courtyard colonnade mirror (activating
 *     the FULL textured CWBVH-8 HitLight + GiSceneMaterials + SW-OMM path!), curved chrome obelisk/spheres,
 *     dual-lobe clearcoat base denoising, and fast-crossing emissive/solid kinetic sculpture elements.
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
  TextureFlags,
  TextureImage,
  TransparencyMode
} from "../../../engine/src/index.ts";
import { Attribute } from "../../../engine/src/geometry/Attribute.ts";
import { Geometry } from "../../../engine/src/geometry/Geometry.ts";
import { GeometryAttribute } from "../../../engine/src/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "../../../engine/src/geometry/GeometryBuilder.ts";
import { buildGeometryOpacityMicromapN3 } from "../../../engine/src/geometry/SparseOpacityMicromap.ts";
import { Sampler2D } from "../../../engine/src/texture/Sampler2D.ts";
import { TextureFilterType } from "../../../engine/src/texture/TextureFilterType.ts";

type Triple = readonly [number, number, number];

export interface ShowcaseViewPose {
  readonly label: string;
  readonly position: Triple;
  readonly target: Triple;
  readonly defaultPreset: ShowcaseLightPreset;
}

export type ShowcaseViewId =
  | "atrium-overview"
  | "alcove-gi-mirror"
  | "openpbr-kinetic-closeup"
  | "gallery-corridor"
  | "gallery-corridor-end";

export type ShowcaseLightPreset = "golden-gallery" | "dusk-megalights";

export interface ShowcaseDynamicState {
  shutterAuto: boolean;
  movingBox: boolean;
  alcoveLightOrbit: boolean;
  specularRibbonSweep: boolean;
}

export const SHOWCASE_VIEWS: Readonly<Record<ShowcaseViewId, ShowcaseViewPose>> = Object.freeze({
  "atrium-overview": {
    label: "1. 中庭全景（M1纹理/OMM + M2太阳/18局光 + M3多跳GI/VBAO + M4混合反射）",
    position: [0.2, 2.55, 8.8],
    target: [0.0, 1.55, -2.6],
    defaultPreset: "golden-gallery"
  },
  "alcove-gi-mirror": {
    label: "2. 深红/钴蓝壁龛 GI + VBAO 柱缝 + 100% 屏外纹理倒影镜",
    position: [-4.25, 1.72, 0.45],
    target: [-6.85, 1.55, -3.15],
    defaultPreset: "golden-gallery"
  },
  "openpbr-kinetic-closeup": {
    label: "3. OpenPBR 1.1 动力学雕塑特写（清漆/薄膜/各向异性/绒毛/微法线/OMM）",
    position: [2.25, 1.72, 2.35],
    target: [0.0, 1.32, -0.85],
    defaultPreset: "golden-gallery"
  },
  "gallery-corridor": {
    label: "4. 掠射纹理大理石长廊（满屏纹理 HitLight + 对向镜面 + 18 局光压测）",
    position: [0.0, 0.92, 9.6],
    target: [0.0, 1.48, -9.5],
    defaultPreset: "golden-gallery"
  },
  "gallery-corridor-end": {
    label: "4B. 纹理大理石长廊动态扫镜终点",
    position: [0.65, 1.08, 3.2],
    target: [-0.45, 1.42, -9.5],
    defaultPreset: "golden-gallery"
  }
});

export const SHOWCASE_DEFAULT_SUN = Object.freeze({ elevationDeg: 32, azimuthDeg: 152, intensity: 3.0 });

// ------------------------------------------------------------------------------------------- procedural textures

function makeTex(label: string, sampler: Sampler2D, srgb: boolean, repeat = true): Texture {
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = srgb ? 1 : 0;
  const tex = Texture.from(image);
  tex.label = label;
  tex.wrapS = repeat ? 1 : 0;
  tex.wrapT = repeat ? 1 : 0;
  tex.minFilter = TextureFilterType.Linear;
  tex.magFilter = TextureFilterType.Linear;
  tex.mipmapFilter = TextureFilterType.Linear;
  tex.flags |= TextureFlags.GenerateMipMaps;
  return tex;
}

function makeConstantEnvTexture(halfValue: number): Texture {
  const sampler = Sampler2D.uint16(4, 16, 16);
  sampler.data.fill(halfValue);
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 2;
  return Texture.from(image);
}

/** 2K VT-class architectural veined marble / terrazzo albedo + matching linear ORM roughness map. */
function makeMarbleTextures(label: string, size: number, baseRgb: Triple, veinRgb: Triple, minR: number, maxR: number): {
  readonly albedo: Texture;
  readonly orm: Texture;
  readonly normal: Texture;
} {
  const alb = Sampler2D.uint8(4, size, size);
  const orm = Sampler2D.uint8(4, size, size);
  const nrm = Sampler2D.uint8(4, size, size);
  const da = alb.data, do_ = orm.data, dn = nrm.data;
  const tiles = 4;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    const tv = (v * tiles) % 1;
    const groutY = tv < 0.018 || tv > 0.982;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const tu = (u * tiles) % 1;
      const groutX = tu < 0.018 || tu > 0.982;
      const grout = groutX || groutY;
      // Smooth deterministic marble veins (multi-frequency phase warp)
      const warp = 0.22 * Math.sin(u * Math.PI * 4 + v * Math.PI * 2) + 0.11 * Math.cos(u * Math.PI * 10 - v * Math.PI * 6);
      const vein = Math.pow(Math.abs(Math.sin((u * 3.0 + v * 2.0 + warp) * Math.PI)), 7.0);
      const tileTint = ((Math.floor(u * tiles) + Math.floor(v * tiles)) & 1) ? 0.94 : 1.04;
      const o = (y * size + x) * 4;
      if (grout) {
        da[o] = 52; da[o + 1] = 50; da[o + 2] = 48; da[o + 3] = 255;
        do_[o] = 180; do_[o + 1] = Math.round(Math.min(0.88, maxR + 0.25) * 255); do_[o + 2] = 0; do_[o + 3] = 255;
        dn[o] = 128; dn[o + 1] = 128; dn[o + 2] = 255; dn[o + 3] = 255;
      } else {
        const t = Math.min(1, vein * 0.85);
        da[o] = Math.min(255, Math.round((baseRgb[0] * (1 - t) + veinRgb[0] * t) * tileTint * 255));
        da[o + 1] = Math.min(255, Math.round((baseRgb[1] * (1 - t) + veinRgb[1] * t) * tileTint * 255));
        da[o + 2] = Math.min(255, Math.round((baseRgb[2] * (1 - t) + veinRgb[2] * t) * tileTint * 255));
        da[o + 3] = 255;
        const r = minR + (maxR - minR) * (0.25 + 0.75 * t);
        do_[o] = 248; do_[o + 1] = Math.round(r * 255); do_[o + 2] = 0; do_[o + 3] = 255;
        const gx = Math.cos((u * 3.0 + v * 2.0 + warp) * Math.PI) * 0.04;
        const gy = Math.sin((u * 4.0 - v * 3.0) * Math.PI) * 0.03;
        const inv = 1 / Math.hypot(gx, gy, 1);
        dn[o] = Math.round((-gx * inv * 0.5 + 0.5) * 255);
        dn[o + 1] = Math.round((-gy * inv * 0.5 + 0.5) * 255);
        dn[o + 2] = Math.round((inv * 0.5 + 0.5) * 255);
        dn[o + 3] = 255;
      }
    }
  }
  return {
    albedo: makeTex(`${label} Albedo`, alb, true),
    orm: makeTex(`${label} ORM`, orm, false),
    normal: makeTex(`${label} Normal`, nrm, false)
  };
}

/** Architectural ashlar limestone block texture + micro-roughness normal map (tests Specular AA + VT/resident Uber). */
function makeAshlarLimestone(label: string, size: number, warmRgb: Triple): {
  readonly albedo: Texture;
  readonly normal: Texture;
  readonly orm: Texture;
} {
  const alb = Sampler2D.uint8(4, size, size);
  const nrm = Sampler2D.uint8(4, size, size);
  const orm = Sampler2D.uint8(4, size, size);
  const da = alb.data, dn = nrm.data, do_ = orm.data;
  const rows = 8, cols = 4;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    const row = Math.floor(v * rows);
    const fv = (v * rows) - row;
    const jointY = fv < 0.045 || fv > 0.955;
    for (let x = 0; x < size; x++) {
      const u = (x / size + (row & 1) * 0.125) % 1;
      const col = Math.floor(u * cols);
      const fu = (u * cols) - col;
      const jointX = fu < 0.025 || fu > 0.975;
      const joint = jointX || jointY;
      const blockHash = Math.sin((row * 17.3 + col * 31.7) * 1.13) * 0.06;
      const grain = 0.04 * Math.sin(u * Math.PI * 32) * Math.cos(v * Math.PI * 24);
      const shade = 1.0 + blockHash + grain;
      const o = (y * size + x) * 4;
      if (joint) {
        da[o] = Math.round(warmRgb[0] * 130);
        da[o + 1] = Math.round(warmRgb[1] * 126);
        da[o + 2] = Math.round(warmRgb[2] * 120);
        da[o + 3] = 255;
        do_[o] = 170; do_[o + 1] = 232; do_[o + 2] = 0; do_[o + 3] = 255;
        const gx = jointX ? (fu < 0.025 ? -0.35 : 0.35) : 0;
        const gy = jointY ? (fv < 0.045 ? -0.35 : 0.35) : 0;
        const inv = 1 / Math.hypot(gx, gy, 1);
        dn[o] = Math.round((gx * inv * 0.5 + 0.5) * 255);
        dn[o + 1] = Math.round((gy * inv * 0.5 + 0.5) * 255);
        dn[o + 2] = Math.round((inv * 0.5 + 0.5) * 255);
        dn[o + 3] = 255;
      } else {
        da[o] = Math.min(255, Math.max(0, Math.round(warmRgb[0] * shade * 255)));
        da[o + 1] = Math.min(255, Math.max(0, Math.round(warmRgb[1] * shade * 255)));
        da[o + 2] = Math.min(255, Math.max(0, Math.round(warmRgb[2] * shade * 255)));
        da[o + 3] = 255;
        const r = Math.min(0.95, Math.max(0.55, 0.78 + blockHash + grain * 1.5));
        do_[o] = 244; do_[o + 1] = Math.round(r * 255); do_[o + 2] = 0; do_[o + 3] = 255;
        // High-frequency micro-normal chiseling for Specular AA stress
        const gx = 0.14 * Math.cos(u * Math.PI * 64 + v * Math.PI * 16);
        const gy = 0.14 * Math.sin(v * Math.PI * 64 - u * Math.PI * 12);
        const inv = 1 / Math.hypot(gx, gy, 1);
        dn[o] = Math.round((-gx * inv * 0.5 + 0.5) * 255);
        dn[o + 1] = Math.round((-gy * inv * 0.5 + 0.5) * 255);
        dn[o + 2] = Math.round((inv * 0.5 + 0.5) * 255);
        dn[o + 3] = 255;
      }
    }
  }
  return {
    albedo: makeTex(`${label} Albedo`, alb, true),
    normal: makeTex(`${label} Normal`, nrm, false),
    orm: makeTex(`${label} ORM`, orm, false)
  };
}

/** High-contrast warm walnut wood slats & brushed bronze panel texture. */
function makeWoodPlankTextures(label: string, size: number): { readonly albedo: Texture; readonly orm: Texture; readonly normal: Texture } {
  const alb = Sampler2D.uint8(4, size, size);
  const orm = Sampler2D.uint8(4, size, size);
  const nrm = Sampler2D.uint8(4, size, size);
  const da = alb.data, do_ = orm.data, dn = nrm.data;
  const planks = 6;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    const pIdx = Math.floor(v * planks);
    const fv = v * planks - pIdx;
    const seam = fv < 0.035 || fv > 0.965;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const ring = 0.5 + 0.5 * Math.sin((v * 26 + 0.35 * Math.sin(u * Math.PI * 4 + pIdx * 1.7)) * Math.PI);
      const tone = 0.78 + 0.22 * ring + 0.07 * Math.sin(pIdx * 2.3);
      const o = (y * size + x) * 4;
      if (seam) {
        da[o] = 36; da[o + 1] = 24; da[o + 2] = 16; da[o + 3] = 255;
        do_[o] = 150; do_[o + 1] = 215; do_[o + 2] = 0; do_[o + 3] = 255;
        dn[o] = 128; dn[o + 1] = fv < 0.035 ? 90 : 166; dn[o + 2] = 245; dn[o + 3] = 255;
      } else {
        da[o] = Math.min(255, Math.round(136 * tone));
        da[o + 1] = Math.min(255, Math.round(84 * tone));
        da[o + 2] = Math.min(255, Math.round(48 * tone));
        da[o + 3] = 255;
        do_[o] = 244; do_[o + 1] = Math.round((0.26 + 0.14 * ring) * 255); do_[o + 2] = 0; do_[o + 3] = 255;
        const gy = 0.06 * Math.cos(v * Math.PI * 26);
        const inv = 1 / Math.hypot(gy, 1);
        dn[o] = 128; dn[o + 1] = Math.round((-gy * inv * 0.5 + 0.5) * 255); dn[o + 2] = Math.round((inv * 0.5 + 0.5) * 255); dn[o + 3] = 255;
      }
    }
  }
  return {
    albedo: makeTex(`${label} Albedo`, alb, true),
    orm: makeTex(`${label} ORM`, orm, false),
    normal: makeTex(`${label} Normal`, nrm, false)
  };
}

/** Crisp ornamental botanical/mashrabiya alpha-cutout screen texture for N=3 SW-OMM + VSM + CWBVH-8 reflections. */
function makeBotanicalLatticeMask(label: string, size: number): {
  readonly texture: Texture;
  readonly rgba: Uint8Array;
  readonly width: number;
  readonly height: number;
} {
  const sampler = Sampler2D.uint8(4, size, size);
  const d = sampler.data;
  const cells = 4;
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    const cv = (v * cells) % 1 - 0.5;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const cu = (u * cells) % 1 - 0.5;
      const border = u < 0.05 || u > 0.95 || v < 0.05 || v > 0.95;
      const r = Math.hypot(cu, cv);
      const ang = Math.atan2(cv, cu);
      const ring = Math.abs(r - 0.34) < 0.048;
      const diag = Math.abs(Math.abs(cu) - Math.abs(cv)) < 0.042;
      const petal = Math.abs(r - (0.16 + 0.12 * Math.cos(ang * 4))) < 0.036;
      const opaque = border || ring || diag || petal;
      const o = (y * size + x) * 4;
      // Patinated dark architectural bronze with warm highlight edge
      const shade = border ? 0.85 : 1.0 + 0.15 * Math.sin((u + v) * Math.PI * 8);
      d[o] = Math.min(255, Math.round(92 * shade));
      d[o + 1] = Math.min(255, Math.round(76 * shade));
      d[o + 2] = Math.min(255, Math.round(52 * shade));
      d[o + 3] = opaque ? 255 : 0;
    }
  }
  const rgba = new Uint8Array(d);
  return { texture: makeTex(label, sampler, true, false), rgba, width: size, height: size };
}

// ------------------------------------------------------------------------------------------- geometry builders

function boxGeometry(name: string, sx: number, sy: number, sz: number, uvScale = 1): Geometry {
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
      UV.push((a * 0.5 + 0.5) * uvScale, (b * 0.5 + 0.5) * uvScale);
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
  return new Geometry(builder.toSourceGeometry({ sourceId: `m1m4:${name}` }));
}

function sphereGeometry(name: string, radius: number, segU = 56, segV = 28): Geometry {
  const P: number[] = [], N: number[] = [], UV: number[] = [], I: number[] = [];
  for (let v = 0; v <= segV; v++) {
    const phi = (v / segV) * Math.PI;
    const sinP = Math.sin(phi), cosP = Math.cos(phi);
    for (let u = 0; u <= segU; u++) {
      const theta = (u / segU) * Math.PI * 2;
      const nx = sinP * Math.cos(theta), ny = cosP, nz = sinP * Math.sin(theta);
      P.push(nx * radius, ny * radius, nz * radius);
      N.push(nx, ny, nz);
      UV.push(u / segU, v / segV);
    }
  }
  const ring = segU + 1;
  for (let v = 0; v < segV; v++) {
    for (let u = 0; u < segU; u++) {
      const a = v * ring + u, b = a + 1, c = a + ring, d = c + 1;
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
  return new Geometry(builder.toSourceGeometry({ sourceId: `m1m4:${name}` }));
}

function cylinderGeometry(name: string, radius: number, height: number, segU = 48): Geometry {
  const P: number[] = [], N: number[] = [], UV: number[] = [], I: number[] = [];
  const halfH = height * 0.5;
  for (let yIdx = 0; yIdx <= 1; yIdx++) {
    const y = yIdx === 0 ? -halfH : halfH;
    for (let u = 0; u <= segU; u++) {
      const theta = (u / segU) * Math.PI * 2;
      const nx = Math.cos(theta), nz = Math.sin(theta);
      P.push(nx * radius, y, nz * radius);
      N.push(nx, 0, nz);
      UV.push(u / segU, yIdx);
    }
  }
  const ring = segU + 1;
  for (let u = 0; u < segU; u++) {
    const a = u, b = u + 1, c = ring + u, d = ring + u + 1;
    I.push(a, c, b, b, c, d);
  }
  for (const dir of [-1, 1] as const) {
    const y = dir * halfH;
    const centerIdx = P.length / 3;
    P.push(0, y, 0); N.push(0, dir, 0); UV.push(0.5, 0.5);
    const startIdx = P.length / 3;
    for (let u = 0; u <= segU; u++) {
      const theta = (u / segU) * Math.PI * 2;
      P.push(Math.cos(theta) * radius, y, Math.sin(theta) * radius);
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
  return new Geometry(builder.toSourceGeometry({ sourceId: `m1m4:${name}` }));
}

/** Torus geometry for curved dual-lobe clearcoat hero sculpture & kinetic rings. */
function torusGeometry(name: string, majorR: number, minorR: number, segU = 56, segV = 24): Geometry {
  const P: number[] = [], N: number[] = [], UV: number[] = [], I: number[] = [];
  for (let u = 0; u <= segU; u++) {
    const th = (u / segU) * Math.PI * 2;
    const ct = Math.cos(th), st = Math.sin(th);
    for (let v = 0; v <= segV; v++) {
      const ph = (v / segV) * Math.PI * 2;
      const cp = Math.cos(ph), sp = Math.sin(ph);
      const r = majorR + minorR * cp;
      P.push(r * ct, minorR * sp, r * st);
      N.push(cp * ct, sp, cp * st);
      UV.push(u / segU, v / segV);
    }
  }
  const ring = segV + 1;
  for (let u = 0; u < segU; u++) {
    for (let v = 0; v < segV; v++) {
      const a = u * ring + v, b = (u + 1) * ring + v, c = a + 1, d = b + 1;
      I.push(a, c, b, b, c, d);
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
  return new Geometry(builder.toSourceGeometry({ sourceId: `m1m4:${name}` }));
}

/** Subdivided plane with N=3 SW-OMM attached for crisp alpha-cutout lattice shadows & reflections. */
function ommLatticePanelGeometry(
  sourceId: string,
  width: number,
  height: number,
  mask: { readonly rgba: Uint8Array; readonly width: number; readonly height: number }
): Geometry {
  const P: number[] = [], N: number[] = [], UV: number[] = [], I: number[] = [];
  const grid = 6;
  for (let gy = 0; gy <= grid; gy++) {
    const v = gy / grid;
    for (let gx = 0; gx <= grid; gx++) {
      const u = gx / grid;
      P.push((u - 0.5) * width, (v - 0.5) * height, 0);
      N.push(0, 0, 1);
      UV.push(u, 1 - v);
    }
  }
  for (let gy = 0; gy < grid; gy++) {
    for (let gx = 0; gx < grid; gx++) {
      const a = gy * (grid + 1) + gx;
      const b = a + 1;
      const c = a + (grid + 1);
      const d = c + 1;
      I.push(a, b, d, a, d, c);
    }
  }
  const indices = new Uint32Array(I);
  const uvs = new Float32Array(UV);
  const builder = new GeometryBuilder();
  builder.name = sourceId;
  builder.index = Attribute.from(indices, 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(P), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(N), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(uvs, 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  const geometry = new Geometry(builder.toSourceGeometry({ sourceId }));
  geometry.opacityMicromap = buildGeometryOpacityMicromapN3({
    indices,
    uvs,
    alphaSource: { width: mask.width, height: mask.height, data: mask.rgba, stride: 4, alphaOffset: 3 },
    alphaCutoff: 0.5,
    isAlphaTested: true
  });
  return geometry;
}

function orientForward(
  node: { localTransform: { quaternion: { set(x: number, y: number, z: number, w: number): void } } },
  forwardDir: Triple,
  upHint: Triple = [0, 1, 0]
): void {
  const flen = Math.hypot(forwardDir[0], forwardDir[1], forwardDir[2]) || 1;
  const fx = forwardDir[0] / flen, fy = forwardDir[1] / flen, fz = forwardDir[2] / flen;
  let ux0 = upHint[0], uy0 = upHint[1], uz0 = upHint[2];
  if (Math.abs(fx * ux0 + fy * uy0 + fz * uz0) > 0.99) {
    ux0 = 0; uy0 = 0; uz0 = 1;
  }
  const rx0 = uy0 * fz - uz0 * fy, ry0 = uz0 * fx - ux0 * fz, rz0 = ux0 * fy - uy0 * fx;
  const rlen = Math.hypot(rx0, ry0, rz0) || 1;
  const rx = rx0 / rlen, ry = ry0 / rlen, rz = rz0 / rlen;
  const ux = fy * rz - fz * ry, uy = fz * rx - fx * rz, uz = fx * ry - fy * rx;
  // Rotation matrix columns: R, U, F -> quaternion
  const tr = rx + uy + fz;
  let qx: number, qy: number, qz: number, qw: number;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1.0) * 2;
    qw = 0.25 * s; qx = (uz - fy) / s; qy = (fx - rz) / s; qz = (ry - ux) / s;
  } else if (rx > uy && rx > fz) {
    const s = Math.sqrt(1.0 + rx - uy - fz) * 2;
    qw = (uz - fy) / s; qx = 0.25 * s; qy = (ux + ry) / s; qz = (fx + rz) / s;
  } else if (uy > fz) {
    const s = Math.sqrt(1.0 + uy - rx - fz) * 2;
    qw = (fx - rz) / s; qx = (ux + ry) / s; qy = 0.25 * s; qz = (fy + uz) / s;
  } else {
    const s = Math.sqrt(1.0 + fz - rx - uy) * 2;
    qw = (ry - ux) / s; qx = (fx + rz) / s; qy = (fy + uz) / s; qz = 0.25 * s;
  }
  node.localTransform.quaternion.set(qx, qy, qz, qw);
}

interface ShowcaseMatSpec {
  readonly color: Triple;
  readonly roughness: number;
  readonly metallic?: number;
  readonly diffuseRoughness?: number;
  readonly emissive?: Triple;
  readonly f82Tint?: Triple;
  readonly thinFilmWeight?: number;
  readonly thinFilmThicknessNm?: number;
  readonly thinFilmIor?: number;
  readonly clearcoat?: number;
  readonly clearcoatRoughness?: number;
  readonly coatDarkening?: number;
  readonly coatIor?: number;
  readonly coatTint?: Triple;
  readonly fuzzWeight?: number;
  readonly fuzzRoughness?: number;
  readonly fuzzColor?: Triple;
  readonly anisotropy?: number;
  readonly anisotropyRotation?: number;
  readonly albedo?: Texture;
  readonly normal?: Texture;
  readonly orm?: Texture;
  readonly uvScale?: readonly [number, number];
  readonly alphaCutoff?: number;
  readonly doubleSided?: boolean;
}

export function createM1M4ShowcaseScene() {
  const scene = new Scene();
  const neutralEnv = makeConstantEnvTexture(0x3c00);
  scene.lights.environment = neutralEnv;
  scene.physical_environment.setSource("physical");
  scene.physical_environment.setSkyIblScale(1.0);

  let meshCount = 0;
  let activePreset: ShowcaseLightPreset = "golden-gallery";
  let sunDir: Triple = [0.55, 0.47, 0.69];

  // Procedural M1 textures (mix of 2K VT-class & 512px resident-class + SW-OMM lattice!)
  const texMarbleDark = makeMarbleTextures("M1M4_VT2K_MarbleDark", 2048, [0.18, 0.19, 0.21], [0.76, 0.72, 0.64], 0.03, 0.14);
  const texTerrazzo = makeMarbleTextures("M1M4_Res512_Terrazzo", 512, [0.64, 0.61, 0.56], [0.34, 0.32, 0.30], 0.18, 0.38);
  const texSlate = makeMarbleTextures("M1M4_Res512_Slate", 512, [0.24, 0.26, 0.30], [0.42, 0.44, 0.48], 0.42, 0.64);
  const texLimestone = makeAshlarLimestone("M1M4_VT2K_Limestone", 2048, [0.76, 0.71, 0.63]);
  const texTerracotta = makeAshlarLimestone("M1M4_Res512_Terracotta", 512, [0.78, 0.34, 0.22]);
  const texWalnut = makeWoodPlankTextures("M1M4_Res512_Walnut", 512);
  const latticeMask = makeBotanicalLatticeMask("M1M4_SWOMM_Lattice", 256);

  function makeMat(name: string, s: ShowcaseMatSpec): StandardMaterial {
    const m = new StandardMaterial();
    m.name = name;
    m.diffuse_color.set(s.color[0], s.color[1], s.color[2], 1);
    m.roughness_factor = s.roughness;
    m.metallic_factor = s.metallic ?? 0;
    if (s.diffuseRoughness !== undefined) m.diffuse_roughness_factor = s.diffuseRoughness;
    if (s.emissive) m.emissive_factor.set(s.emissive[0], s.emissive[1], s.emissive[2], 1);
    if (s.f82Tint) m.f82_tint.set(s.f82Tint[0], s.f82Tint[1], s.f82Tint[2], 1);
    if (s.thinFilmWeight !== undefined) m.thin_film_weight = s.thinFilmWeight;
    if (s.thinFilmThicknessNm !== undefined) m.thin_film_thickness_nm = s.thinFilmThicknessNm;
    if (s.thinFilmIor !== undefined) m.thin_film_ior = s.thinFilmIor;
    if (s.clearcoat !== undefined) m.clearcoat_factor = s.clearcoat;
    if (s.clearcoatRoughness !== undefined) m.clearcoat_roughness_factor = s.clearcoatRoughness;
    if (s.coatDarkening !== undefined) m.coat_darkening_factor = s.coatDarkening;
    if (s.coatIor !== undefined) m.coat_ior_factor = s.coatIor;
    if (s.coatTint) m.coat_tint.set(s.coatTint[0], s.coatTint[1], s.coatTint[2], 1);
    if (s.fuzzWeight !== undefined) m.fuzz_weight = s.fuzzWeight;
    if (s.fuzzRoughness !== undefined) m.fuzz_roughness = s.fuzzRoughness;
    if (s.fuzzColor) m.fuzz_color.set(s.fuzzColor[0], s.fuzzColor[1], s.fuzzColor[2], 1);
    if (s.anisotropy !== undefined) m.anisotropy_strength = s.anisotropy;
    if (s.anisotropyRotation !== undefined) m.anisotropy_rotation = s.anisotropyRotation;
    if (s.albedo) {
      m.texture_albedo = s.albedo;
      m.base_color_uv_scale = [s.uvScale?.[0] ?? 1, s.uvScale?.[1] ?? 1];
      m.base_color_uv_offset = [0, 0];
    }
    if (s.normal) {
      m.texture_normal = s.normal;
      m.normal_uv_scale = [s.uvScale?.[0] ?? 1, s.uvScale?.[1] ?? 1];
    }
    if (s.orm) {
      m.texture_orm = s.orm;
      m.orm_uv_scale = [s.uvScale?.[0] ?? 1, s.uvScale?.[1] ?? 1];
    }
    if (s.alphaCutoff !== undefined) {
      m.transparency_mode = TransparencyMode.AlphaTested;
      m.alpha_cutoff = s.alphaCutoff;
    }
    if (s.doubleSided) m.draw_side = DrawSide.Double;
    return m;
  }

  // Materials spanning M1 OpenPBR 1.1 + textured VT/resident + M3 bounce walls + M4 full roughness spectrum
  const matMarbleFloor = makeMat("M1M4_MarbleFloor_Polished", {
    color: [1, 1, 1], roughness: 1.0, metallic: 0.0,
    albedo: texMarbleDark.albedo, orm: texMarbleDark.orm, normal: texMarbleDark.normal, uvScale: [3, 5]
  });
  const matTerrazzoFloor = makeMat("M1M4_TerrazzoFloor_Satin", {
    color: [1, 1, 1], roughness: 1.0, metallic: 0.0,
    albedo: texTerrazzo.albedo, orm: texTerrazzo.orm, normal: texTerrazzo.normal, uvScale: [3, 4]
  });
  const matSlateFloor = makeMat("M1M4_SlateFloor_Rough", {
    color: [1, 1, 1], roughness: 1.0, metallic: 0.0,
    albedo: texSlate.albedo, orm: texSlate.orm, normal: texSlate.normal, uvScale: [3, 4]
  });
  const matLimestone = makeMat("M1M4_Limestone_EON", {
    color: [1, 1, 1], roughness: 1.0, metallic: 0.0, diffuseRoughness: 0.85,
    albedo: texLimestone.albedo, normal: texLimestone.normal, orm: texLimestone.orm, uvScale: [2.5, 1.5]
  });
  const matTerracotta = makeMat("M1M4_Terracotta_Bounce", {
    color: [1, 1, 1], roughness: 1.0, metallic: 0.0, diffuseRoughness: 0.8,
    albedo: texTerracotta.albedo, normal: texTerracotta.normal, orm: texTerracotta.orm, uvScale: [2.0, 1.5]
  });
  const matWalnutCoat = makeMat("M1M4_Walnut_Clearcoat", {
    color: [1, 1, 1], roughness: 1.0, metallic: 0.0,
    clearcoat: 1.0, clearcoatRoughness: 0.04, coatDarkening: 0.0, coatIor: 1.52,
    albedo: texWalnut.albedo, orm: texWalnut.orm, normal: texWalnut.normal, uvScale: [2, 2]
  });
  const matCrimsonPlaster = makeMat("M1M4_CrimsonPlaster_EON", { color: [0.80, 0.09, 0.07], roughness: 0.88, diffuseRoughness: 0.9 });
  const matCobaltPlaster = makeMat("M1M4_CobaltPlaster_EON", { color: [0.08, 0.24, 0.78], roughness: 0.88, diffuseRoughness: 0.9 });
  const matOchrePlaster = makeMat("M1M4_OchrePlaster_EON", { color: [0.84, 0.58, 0.14], roughness: 0.84, diffuseRoughness: 0.75 });
  const matDarkBronze = makeMat("M1M4_Bronze_F82", {
    color: [0.68, 0.48, 0.28], roughness: 0.28, metallic: 1.0, f82Tint: [0.95, 0.78, 0.52]
  });
  const matBrushedBrass = makeMat("M1M4_BrushedBrass_Aniso", {
    color: [0.88, 0.72, 0.36], roughness: 0.26, metallic: 1.0, anisotropy: 0.85, anisotropyRotation: 0.0, f82Tint: [1.0, 0.88, 0.62]
  });
  const matClearcoatCrimson = makeMat("M1M4_Clearcoat_CrimsonArch", {
    color: [0.76, 0.05, 0.06], roughness: 0.22, metallic: 0.65,
    clearcoat: 1.0, clearcoatRoughness: 0.02, coatDarkening: 0.0, coatIor: 1.56
  });
  const matClearcoatEmerald = makeMat("M1M4_Clearcoat_EmeraldPanel", {
    color: [0.06, 0.42, 0.24], roughness: 0.38, metallic: 0.35,
    clearcoat: 1.0, clearcoatRoughness: 0.03, coatDarkening: 0.0, coatIor: 1.54
  });
  const matThinFilm = makeMat("M1M4_ThinFilm_Iridescent", {
    color: [0.18, 0.20, 0.26], roughness: 0.12, metallic: 0.85,
    thinFilmWeight: 1.0, thinFilmThicknessNm: 460, thinFilmIor: 1.38
  });
  const matVelvetFuzz = makeMat("M1M4_Velvet_Fuzz", {
    color: [0.18, 0.06, 0.28], roughness: 0.88, metallic: 0.0,
    fuzzWeight: 1.0, fuzzRoughness: 0.45, fuzzColor: [0.82, 0.56, 0.96]
  });
  const matMirror = makeMat("M1M4_Mirror_r002", { color: [0.94, 0.94, 0.95], roughness: 0.02, metallic: 1.0 });
  const matChrome = makeMat("M1M4_Chrome_r004", { color: [0.92, 0.93, 0.95], roughness: 0.04, metallic: 1.0 });
  const matSatinSteel = makeMat("M1M4_SatinSteel_r018", { color: [0.84, 0.86, 0.90], roughness: 0.18, metallic: 1.0 });
  const matLatticeOmm = makeMat("M1M4_Lattice_SWOMM", {
    color: [1, 1, 1], roughness: 0.38, metallic: 0.72,
    albedo: latticeMask.texture, alphaCutoff: 0.5, doubleSided: true
  });
  const matEmissiveWarm = makeMat("M1M4_Emissive_WarmStrip", { color: [0.1, 0.1, 0.1], roughness: 0.9, emissive: [8.5, 6.2, 3.2] });
  const matEmissiveCyan = makeMat("M1M4_Emissive_CyanAccent", { color: [0.1, 0.1, 0.1], roughness: 0.9, emissive: [2.2, 7.4, 9.5] });

  const boxCache = new Map<string, Geometry>();
  const getBox = (sx: number, sy: number, sz: number, uv = 1): Geometry => {
    const k = `${sx.toFixed(3)}x${sy.toFixed(3)}x${sz.toFixed(3)}_${uv}`;
    let g = boxCache.get(k);
    if (!g) { g = boxGeometry(`box_${k}`, sx, sy, sz, uv); boxCache.set(k, g); }
    return g;
  };
  const addBox = (name: string, pos: Triple, size: Triple, mat: StandardMaterial, rotYDeg = 0, uv = 1): Mesh => {
    const m = Mesh.from(getBox(size[0], size[1], size[2], uv), mat);
    m.name = name;
    m.position.set(pos[0], pos[1], pos[2]);
    if (rotYDeg !== 0) {
      const h = (rotYDeg * Math.PI) / 360;
      m.localTransform.quaternion.set(0, Math.sin(h), 0, Math.cos(h));
    }
    m.castShadow = true;
    m.receiveShadow = true;
    m.updateMatrices();
    scene.add(m);
    meshCount++;
    return m;
  };
  const addMesh = (name: string, geo: Geometry, pos: Triple, mat: StandardMaterial, rotYDeg = 0): Mesh => {
    const m = Mesh.from(geo, mat);
    m.name = name;
    m.position.set(pos[0], pos[1], pos[2]);
    if (rotYDeg !== 0) {
      const h = (rotYDeg * Math.PI) / 360;
      m.localTransform.quaternion.set(0, Math.sin(h), 0, Math.cos(h));
    }
    m.castShadow = true;
    m.receiveShadow = true;
    m.updateMatrices();
    scene.add(m);
    meshCount++;
    return m;
  };

  // =========================================================================
  // 1. MULTI-ROUGHNESS TEXTURED GALLERY FLOOR (r = 0.03 marble -> 0.18..0.38 terrazzo -> 0.42..0.64 slate)
  // =========================================================================
  addBox("Floor_CenterMarbleRunway", [0, -0.1, -1.0], [5.2, 0.2, 24.0], matMarbleFloor);
  addBox("Floor_LeftTerrazzo", [-5.4, -0.1, -1.0], [5.6, 0.2, 24.0], matTerrazzoFloor);
  addBox("Floor_RightSlate", [5.4, -0.1, -1.0], [5.6, 0.2, 24.0], matSlateFloor);
  // Subtle recessed bronze inlay strips along floor transitions (VBAO micro-crevices + specular glints)
  addBox("Floor_InlayLeft", [-2.62, 0.008, -1.0], [0.09, 0.016, 23.6], matBrushedBrass);
  addBox("Floor_InlayRight", [2.62, 0.008, -1.0], [0.09, 0.016, 23.6], matBrushedBrass);
  addBox("OuterCourtyardPlinth", [0, -0.24, 1.0], [34.0, 0.22, 34.0], matSlateFloor);

  // =========================================================================
  // 2. ARCHITECTURAL SHELL, COLONNADE, OVERHEAD PERGOLA & MOTORIZED SKYLIGHT LOUVERS
  // =========================================================================
  addBox("Wall_BackNorth", [0, 3.2, -12.6], [17.0, 6.4, 0.45], matLimestone);
  addBox("Wall_LeftWest", [-8.3, 3.2, -1.0], [0.45, 6.4, 23.6], matLimestone);
  addBox("Wall_RightEast", [8.3, 3.2, -1.0], [0.45, 6.4, 23.6], matLimestone);
  // Roof wings leaving a wide central sunlit skylight aperture (x in [-3.4, +3.4], z in [-8.5, +6.5])
  addBox("Roof_LeftWing", [-5.9, 6.2, -1.0], [5.2, 0.35, 23.8], matLimestone);
  addBox("Roof_RightWing", [5.9, 6.2, -1.0], [5.2, 0.35, 23.8], matLimestone);
  addBox("Roof_NorthCap", [0, 6.2, -10.6], [7.2, 0.35, 4.4], matLimestone);
  addBox("Roof_SouthCap", [0, 6.2, 8.8], [7.2, 0.35, 4.4], matLimestone);

  // 8 pairs of fluted architectural limestone + bronze columns lining the gallery (VBAO + VSM shadows)
  const colCyl = cylinderGeometry("gallery_column", 0.26, 5.8, 32);
  for (let i = 0; i < 6; i++) {
    const z = 6.2 - i * 3.4;
    for (const side of [-1, 1] as const) {
      const x = side * 3.45;
      addMesh(`Col_${side < 0 ? "L" : "R"}_${i}`, colCyl, [x, 3.05, z], matLimestone);
      addBox(`ColBase_${side < 0 ? "L" : "R"}_${i}`, [x, 0.16, z], [0.74, 0.32, 0.74], matDarkBronze);
      addBox(`ColCap_${side < 0 ? "L" : "R"}_${i}`, [x, 5.95, z], [0.76, 0.24, 0.76], matDarkBronze);
    }
  }

  // Motorized overhead skylight louver blades (shutterAuto sweeps sun shafts across GI + reflections!)
  const louverBlades: { readonly mesh: Mesh; readonly baseZ: number }[] = [];
  for (let i = 0; i < 8; i++) {
    const z = -6.8 + i * 1.75;
    const blade = addBox(`SkylightLouver_${i}`, [0, 6.08, z], [6.8, 0.08, 0.68], matDarkBronze);
    louverBlades.push({ mesh: blade, baseZ: z });
  }

  // =========================================================================
  // 3. SW-OMM (N=3) ALPHA-CUTOUT BOTANICAL BRONZE LATTICE SCREENS (M1 x M2 x M4!)
  // Placed overhead in the skylight AND vertically flanking the sculpture & mirror!
  // =========================================================================
  const ommGeoTall = ommLatticePanelGeometry("m1m4:lattice_tall", 2.4, 3.6, latticeMask);
  const ommGeoRoof = ommLatticePanelGeometry("m1m4:lattice_roof", 3.2, 3.2, latticeMask);
  addMesh("Lattice_Screen_RightFront", ommGeoTall, [3.15, 2.0, -1.6], matLatticeOmm, -30);
  addMesh("Lattice_Screen_LeftMid", ommGeoTall, [-3.15, 2.0, -5.0], matLatticeOmm, 28);
  addMesh("Lattice_Screen_BackCenter", ommGeoTall, [0.0, 2.2, -9.2], matLatticeOmm, 0);
  // Horizontal overhead botanical filigree casting dappled SW-OMM sunlight onto hero sculpture & marble floor
  const roofLattice = Mesh.from(ommGeoRoof, matLatticeOmm);
  roofLattice.name = "Lattice_Skylight_Canopy";
  roofLattice.position.set(0.3, 5.65, -0.4);
  const qx45 = Math.sin(Math.PI / 4);
  roofLattice.localTransform.quaternion.set(qx45, 0, 0, qx45);
  roofLattice.castShadow = true;
  roofLattice.receiveShadow = true;
  roofLattice.updateMatrices();
  scene.add(roofLattice);
  meshCount++;

  // =========================================================================
  // 4. DEEP COLORED GI ALCOVES + 2.5 CM THIN WALL + 32-BIT VBAO CREVICES + TALL TEXTURED-HITLIGHT MIRROR
  // =========================================================================
  // West Alcove (x in [-8.0, -3.8], z in [-5.8, +0.6]): Crimson & Cobalt bounce walls + 2.5 cm thin divider + Mirror
  addBox("AlcoveW_CrimsonWall", [-7.95, 2.4, -2.6], [0.22, 4.8, 6.4], matCrimsonPlaster);
  addBox("AlcoveW_CobaltBack", [-5.9, 2.4, -5.7], [4.2, 4.8, 0.22], matCobaltPlaster);
  addBox("AlcoveW_ThinPartition25mm", [-5.4, 1.85, -1.1], [2.6, 3.7, 0.025], matLimestone);
  addBox("AlcoveW_WalnutBench", [-6.6, 0.42, -3.6], [1.4, 0.14, 2.6], matWalnutCoat);
  // Slotted VBAO micro-crevice ribs under the bench & along the crimson alcove baseboard
  for (let s = 0; s < 5; s++) {
    addBox(`AlcoveW_BenchRib_${s}`, [-6.6, 0.18, -4.5 + s * 0.45], [1.22, 0.34, 0.08], matDarkBronze);
  }
  // Tall mirror mounted inside West Alcove angled slightly toward the off-screen sunlit courtyard colonnade behind camera!
  addBox("AlcoveW_MirrorFrame", [-7.72, 2.05, -2.6], [0.12, 3.4, 3.6], matBrushedBrass);
  addBox("AlcoveW_TallMirror", [-7.64, 2.05, -2.6], [0.04, 3.16, 3.36], matMirror);

  // East Alcove (x in [+3.8, +8.0], z in [-5.8, +0.6]): Ochre & Terracotta textured walls + Clearcoat walnut gallery wall + Opposing Mirror
  addBox("AlcoveE_TerracottaWall", [7.95, 2.4, -2.6], [0.22, 4.8, 6.4], matTerracotta);
  addBox("AlcoveE_OchreBack", [5.9, 2.4, -5.7], [4.2, 4.8, 0.22], matOchrePlaster);
  addBox("AlcoveE_WalnutPanel", [7.72, 2.05, -2.6], [0.14, 3.3, 3.8], matWalnutCoat);
  addBox("AlcoveE_OpposingMirror", [7.62, 2.05, -2.6], [0.04, 2.75, 2.4], matMirror);
  addBox("AlcoveE_ClearcoatEmerald", [5.9, 1.65, -5.42], [2.8, 2.6, 0.12], matClearcoatEmerald);

  // 100% Off-Screen Sunlit Courtyard Colonnade behind camera (z = +12.5..+14.8) reflected in mirrors & marble floor!
  addBox("Offscreen_TerracottaFacade", [0, 3.0, 14.6], [18.0, 6.0, 0.5], matTerracotta);
  addBox("Offscreen_CobaltFrieze", [0, 4.8, 14.25], [16.5, 1.3, 0.2], matCobaltPlaster);
  addBox("Offscreen_CrimsonBanner", [-4.2, 2.4, 14.2], [3.2, 3.6, 0.18], matCrimsonPlaster);
  addBox("Offscreen_OchreBanner", [4.2, 2.4, 14.2], [3.2, 3.6, 0.18], matOchrePlaster);
  for (let i = -3; i <= 3; i++) {
    addBox(`Offscreen_SunlitPier_${i}`, [i * 2.2, 2.4, 13.6], [0.38, 4.8, 0.38], matLimestone);
  }
  addBox("Offscreen_EmissiveSign", [0, 2.7, 14.15], [3.6, 0.32, 0.12], matEmissiveWarm);

  // North Gallery Mirror & Emissive Architectural Ribbon (anchors gallery-corridor vista!)
  addBox("North_GrandMirrorFrame", [0, 2.2, -12.22], [5.4, 4.0, 0.16], matBrushedBrass);
  addBox("North_GrandMirror", [0, 2.2, -12.12], [5.0, 3.65, 0.05], matMirror);
  addBox("North_EmissiveCrown", [0, 4.45, -12.15], [5.8, 0.18, 0.16], matEmissiveWarm);
  addBox("North_CyanTrimL", [-3.0, 2.2, -12.15], [0.12, 3.8, 0.14], matEmissiveCyan);
  addBox("North_CyanTrimR", [3.0, 2.2, -12.15], [0.12, 3.8, 0.14], matEmissiveCyan);

  // =========================================================================
  // 5. HERO OPENPBR 1.1 KINETIC CENTERPIECE (x=0, z=-0.8)
  // =========================================================================
  // Stepped velvet-fuzz & bronze plinth (tight VBAO steps + fuzz sheen)
  addBox("Hero_PlinthBase", [0, 0.14, -0.8], [3.4, 0.28, 2.6], matDarkBronze);
  addBox("Hero_PlinthVelvet", [0, 0.44, -0.8], [2.6, 0.34, 1.9], matVelvetFuzz);
  // Hero curved Dual-Lobe Clearcoat crimson torus arch
  const heroTorusGeo = torusGeometry("hero_clearcoat_torus", 0.72, 0.20, 64, 28);
  const heroClearcoatTorus = addMesh("Hero_ClearcoatCrimsonTorus", heroTorusGeo, [0.0, 1.48, -0.8], matClearcoatCrimson);
  // Stand torus upright (rotate 90 deg around X)
  heroClearcoatTorus.localTransform.quaternion.set(qx45, 0, 0, qx45);
  heroClearcoatTorus.updateMatrices();

  // Flanking OpenPBR 1.1 hero specimens on the plinth
  const heroSphereGeo = sphereGeometry("hero_sphere", 0.34, 56, 28);
  addMesh("Hero_ThinFilmSphere", heroSphereGeo, [-0.95, 0.96, -0.35], matThinFilm);
  addMesh("Hero_ChromeSphere", heroSphereGeo, [0.95, 0.96, -0.35], matChrome);
  const heroBrassCylGeo = cylinderGeometry("hero_aniso_brass", 0.24, 1.15, 48);
  addMesh("Hero_BrushedBrassCylinder", heroBrassCylGeo, [0.98, 1.18, -1.25], matBrushedBrass);
  addBox("Hero_ChromeObelisk", [-0.98, 1.28, -1.25], [0.36, 1.35, 0.36], matMirror, 24);

  // =========================================================================
  // 6. KINETIC MOVING PROPS (60 FPS dynamic stress for M2 VSM + M3 GI + M4 zero-ghosting!)
  // =========================================================================
  const kineticShuttle = addBox("Kinetic_EmissiveShuttle", [-2.15, 2.65, 1.35], [0.95, 0.42, 0.16], matEmissiveWarm);
  const kineticMonolith = addBox("Kinetic_BronzeMonolith", [2.35, 1.15, -2.65], [0.58, 1.65, 0.26], matCrimsonPlaster);
  const kineticRingGeo = torusGeometry("kinetic_ring", 1.18, 0.055, 48, 16);
  const kineticRingA = addMesh("Kinetic_SatinRingA", kineticRingGeo, [0.0, 1.52, -0.8], matSatinSteel);
  const kineticRingB = addMesh("Kinetic_BrassRingB", kineticRingGeo, [0.0, 1.52, -0.8], matBrushedBrass);

  // =========================================================================
  // 7. 18 LOCAL LIGHTS (4 RectAreaLights + 6 SpotLights + 8 PointLights -> MegaLightsV2 + LocalVSM + GiLightGrid!)
  // =========================================================================
  const rectLights: { readonly light: RectAreaLight; readonly basePos: Triple; readonly baseIntensity: number }[] = [];
  const rectSpecs: readonly { name: string; pos: Triple; dir: Triple; w: number; h: number; color: Triple; intensity: number; twoSided?: boolean }[] = [
    { name: "Rect_WestAlcoveSoftbox", pos: [-5.8, 4.3, -2.6], dir: [0, -1, 0], w: 2.2, h: 1.4, color: [1.0, 0.90, 0.76], intensity: 140 },
    { name: "Rect_EastAlcoveSoftbox", pos: [5.8, 4.3, -2.6], dir: [0, -1, 0], w: 2.2, h: 1.4, color: [0.80, 0.92, 1.0], intensity: 140 },
    { name: "Rect_HeroOverheadStrip", pos: [0.0, 4.5, -0.8], dir: [0, -1, 0], w: 3.0, h: 0.55, color: [1.0, 0.95, 0.86], intensity: 180, twoSided: true },
    { name: "Rect_NorthCorridorWash", pos: [0.0, 4.6, -8.8], dir: [0, -0.85, -0.52], w: 3.4, h: 0.75, color: [1.0, 0.88, 0.70], intensity: 160 }
  ];
  for (const rs of rectSpecs) {
    const rl = new RectAreaLight();
    rl.name = rs.name;
    rl.width = rs.w;
    rl.height = rs.h;
    rl.color.set(rs.color[0], rs.color[1], rs.color[2], 1);
    rl.intensity = rs.intensity;
    rl.distance = 0;
    rl.twoSided = Boolean(rs.twoSided);
    rl.areaRole = "direct";
    rl.casts_shadow = true;
    rl.localTransform.position.set(rs.pos[0], rs.pos[1], rs.pos[2]);
    orientForward(rl, rs.dir);
    rl.updateMatrices();
    scene.add(rl);
    rectLights.push({ light: rl, basePos: rs.pos, baseIntensity: rs.intensity });
  }

  const spotLights: { readonly light: SpotLight; readonly basePos: Triple; readonly target: Triple; readonly baseIntensity: number }[] = [];
  const spotSpecs: readonly { name: string; pos: Triple; target: Triple; color: Triple; intensity: number; angle: number; radius: number }[] = [
    { name: "Spot_HeroClearcoatKey", pos: [2.2, 4.2, 1.6], target: [0.0, 1.35, -0.8], color: [1.0, 0.92, 0.80], intensity: 85, angle: 0.62, radius: 0.14 },
    { name: "Spot_HeroThinFilmRim", pos: [-2.4, 4.0, 1.2], target: [-0.8, 1.05, -0.5], color: [0.74, 0.88, 1.0], intensity: 75, angle: 0.58, radius: 0.14 },
    { name: "Spot_AlcoveWMirror", pos: [-4.6, 4.1, -0.6], target: [-7.4, 1.8, -2.6], color: [1.0, 0.86, 0.70], intensity: 68, angle: 0.68, radius: 0.16 },
    { name: "Spot_AlcoveECoat", pos: [4.6, 4.1, -1.8], target: [6.2, 1.6, -5.2], color: [1.0, 0.90, 0.78], intensity: 68, angle: 0.68, radius: 0.16 },
    { name: "Spot_CorridorLeft", pos: [-2.6, 4.4, -5.5], target: [0.0, 0.2, -7.2], color: [1.0, 0.85, 0.66], intensity: 72, angle: 0.65, radius: 0.15 },
    { name: "Spot_CorridorRight", pos: [2.6, 4.4, -5.5], target: [0.0, 0.2, -7.2], color: [0.76, 0.90, 1.0], intensity: 72, angle: 0.65, radius: 0.15 }
  ];
  for (const ss of spotSpecs) {
    const sl = new SpotLight();
    sl.name = ss.name;
    sl.color.set(ss.color[0], ss.color[1], ss.color[2], 1);
    sl.intensity = ss.intensity;
    sl.distance = 0;
    sl.angle = ss.angle;
    sl.penumbra = 0.30;
    sl.radius = ss.radius;
    sl.casts_shadow = true;
    sl.localTransform.position.set(ss.pos[0], ss.pos[1], ss.pos[2]);
    orientForward(sl, [ss.target[0] - ss.pos[0], ss.target[1] - ss.pos[1], ss.target[2] - ss.pos[2]]);
    sl.updateMatrices();
    scene.add(sl);
    spotLights.push({ light: sl, basePos: ss.pos, target: ss.target, baseIntensity: ss.intensity });
  }

  const pointLights: { readonly light: PointLight; readonly basePos: Triple; readonly baseIntensity: number }[] = [];
  const pointSpecs: readonly { name: string; pos: Triple; color: Triple; intensity: number; radius: number; shadow: boolean }[] = [
    { name: "Point_AlcoveW_Deep", pos: [-6.4, 2.2, -4.4], color: [1.0, 0.62, 0.42], intensity: 28, radius: 0.18, shadow: true },
    { name: "Point_AlcoveE_Deep", pos: [6.4, 2.2, -4.4], color: [0.48, 0.78, 1.0], intensity: 28, radius: 0.18, shadow: true },
    { name: "Point_ColL_Front", pos: [-4.4, 2.8, 3.8], color: [1.0, 0.88, 0.72], intensity: 24, radius: 0.16, shadow: true },
    { name: "Point_ColR_Front", pos: [4.4, 2.8, 3.8], color: [0.85, 0.92, 1.0], intensity: 24, radius: 0.16, shadow: true },
    { name: "Point_ColL_Rear", pos: [-4.4, 2.8, -8.0], color: [1.0, 0.82, 0.62], intensity: 26, radius: 0.16, shadow: true },
    { name: "Point_ColR_Rear", pos: [4.4, 2.8, -8.0], color: [0.80, 0.90, 1.0], intensity: 26, radius: 0.16, shadow: true },
    { name: "Point_HeroOrbitWarm", pos: [1.6, 2.1, 0.5], color: [1.0, 0.84, 0.58], intensity: 32, radius: 0.14, shadow: true },
    { name: "Point_NorthMirrorAccent", pos: [0.0, 3.1, -10.4], color: [1.0, 0.92, 0.82], intensity: 36, radius: 0.16, shadow: true }
  ];
  for (const ps of pointSpecs) {
    const pl = new PointLight();
    pl.name = ps.name;
    pl.color.set(ps.color[0], ps.color[1], ps.color[2], 1);
    pl.intensity = ps.intensity;
    pl.distance = 0;
    pl.radius = ps.radius;
    pl.casts_shadow = ps.shadow;
    pl.localTransform.position.set(ps.pos[0], ps.pos[1], ps.pos[2]);
    pl.updateMatrices();
    scene.add(pl);
    pointLights.push({ light: pl, basePos: ps.pos, baseIntensity: ps.intensity });
  }

  // ------------------------------------------------------------------------------------------- lighting & dynamics
  function setSun(elevationDeg: number, azimuthDeg: number, intensity: number = SHOWCASE_DEFAULT_SUN.intensity): void {
    const el = (elevationDeg * Math.PI) / 180;
    const az = (azimuthDeg * Math.PI) / 180;
    const ce = Math.cos(el);
    sunDir = [ce * Math.sin(az), Math.sin(el), ce * Math.cos(az)];
    scene.physical_environment.setSolarEnabled(intensity > 0.001);
    scene.physical_environment.setSun(sunDir, [1.474 * intensity, 1.8504 * intensity, 1.91198 * intensity]);
  }

  function setLightPreset(preset: string): void {
    activePreset = preset === "dusk-megalights" ? "dusk-megalights" : "golden-gallery";
    if (activePreset === "dusk-megalights") {
      setSun(10, 48, 0.95);
      for (const r of rectLights) r.light.intensity = r.baseIntensity * 1.45;
      for (const s of spotLights) s.light.intensity = s.baseIntensity * 1.45;
      for (const p of pointLights) p.light.intensity = p.baseIntensity * 1.55;
    } else {
      setSun(SHOWCASE_DEFAULT_SUN.elevationDeg, SHOWCASE_DEFAULT_SUN.azimuthDeg, SHOWCASE_DEFAULT_SUN.intensity);
      for (const r of rectLights) r.light.intensity = r.baseIntensity;
      for (const s of spotLights) s.light.intensity = s.baseIntensity;
      for (const p of pointLights) p.light.intensity = p.baseIntensity;
    }
  }

  function setLampPower(power: number): void {
    const scale = Math.max(0, power) / 18;
    for (const r of rectLights) r.light.intensity = r.baseIntensity * scale;
    for (const s of spotLights) s.light.intensity = s.baseIntensity * scale;
    for (const p of pointLights) p.light.intensity = p.baseIntensity * scale;
  }

  function updateDynamic(seconds: number, dyn: ShowcaseDynamicState): void {
    // 1. Motorized overhead skylight louvers (sweeps VSM/CWBVH sunlight shafts + GI bounce!)
    const louverAngle = dyn.shutterAuto ? 0.82 * Math.sin(seconds * 1.8) : 0.22;
    const sLx = Math.sin(louverAngle * 0.5), cLx = Math.cos(louverAngle * 0.5);
    for (let i = 0; i < louverBlades.length; i++) {
      const b = louverBlades[i]!;
      b.mesh.localTransform.quaternion.set(sLx, 0, 0, cLx);
      b.mesh.updateMatrices();
    }

    // 2. Fast-crossing emissive shuttle + solid crimson monolith (tests M2 shadow + M3 GI + M4 zero-ghosting!)
    if (dyn.movingBox) {
      const sx = -2.15 + Math.sin(seconds * 2.4) * 3.2;
      const sy = 2.65 + Math.cos(seconds * 1.9) * 0.45;
      kineticShuttle.position.set(sx, sy, 1.35);
      kineticShuttle.updateMatrices();
      const mx = 2.35 - Math.sin(seconds * 2.0) * 3.8;
      const mz = -2.65 + Math.cos(seconds * 1.5) * 1.6;
      kineticMonolith.position.set(mx, 1.15, mz);
      const myaw = seconds * 0.9;
      kineticMonolith.localTransform.quaternion.set(0, Math.sin(myaw * 0.5), 0, Math.cos(myaw * 0.5));
      kineticMonolith.updateMatrices();
    } else {
      kineticShuttle.position.set(-2.15, 2.65, 1.35);
      kineticShuttle.updateMatrices();
      kineticMonolith.position.set(2.35, 1.15, -2.65);
      kineticMonolith.localTransform.quaternion.set(0, 0, 0, 1);
      kineticMonolith.updateMatrices();
    }

    // 3. Orbiting & pulsing local MegaLights (6 point/spot + 2 sweeping RectAreaLights)
    const mult = activePreset === "dusk-megalights" ? 1.45 : 1.0;
    if (dyn.alcoveLightOrbit) {
      const orbitP = pointLights[6]!;
      orbitP.light.localTransform.position.set(
        Math.cos(seconds * 2.2) * 2.1,
        2.15 + Math.sin(seconds * 3.1) * 0.45,
        -0.8 + Math.sin(seconds * 2.2) * 2.1
      );
      orbitP.light.intensity = orbitP.baseIntensity * mult * (0.45 + 0.85 * (0.5 + 0.5 * Math.sin(seconds * 4.5)));
      orbitP.light.updateMatrices();

      // Pulse deep alcove accent points & sweep hero overhead strip
      for (let i = 0; i < 2; i++) {
        const p = pointLights[i]!;
        p.light.intensity = p.baseIntensity * mult * (0.35 + 1.15 * (0.5 + 0.5 * Math.sin(seconds * 3.4 + i * Math.PI)));
      }
      const heroRect = rectLights[2]!;
      heroRect.light.localTransform.position.set(Math.sin(seconds * 1.7) * 1.4, heroRect.basePos[1], heroRect.basePos[2]);
      heroRect.light.updateMatrices();

      const keySpot = spotLights[0]!;
      const ktx = Math.sin(seconds * 2.0) * 1.3;
      orientForward(keySpot.light, [ktx - keySpot.basePos[0], 1.25 - keySpot.basePos[1], -0.8 - keySpot.basePos[2]]);
      keySpot.light.updateMatrices();
    } else {
      for (const p of pointLights) {
        p.light.localTransform.position.set(p.basePos[0], p.basePos[1], p.basePos[2]);
        p.light.intensity = p.baseIntensity * mult;
        p.light.updateMatrices();
      }
      for (const r of rectLights) {
        r.light.localTransform.position.set(r.basePos[0], r.basePos[1], r.basePos[2]);
        r.light.intensity = r.baseIntensity * mult;
        r.light.updateMatrices();
      }
      for (const s of spotLights) {
        orientForward(s.light, [s.target[0] - s.basePos[0], s.target[1] - s.basePos[1], s.target[2] - s.basePos[2]]);
        s.light.updateMatrices();
      }
    }

    // 4. Spinning specular kinetic brass/steel rings around hero clearcoat sculpture
    const a1 = dyn.specularRibbonSweep ? seconds * 1.65 : 0.35;
    const a2 = dyn.specularRibbonSweep ? -seconds * 1.35 : -0.55;
    kineticRingA.localTransform.quaternion.set(
      Math.sin(a1 * 0.5) * 0.65,
      Math.sin(a1 * 0.5) * 0.76,
      0,
      Math.cos(a1 * 0.5)
    );
    kineticRingA.updateMatrices();
    kineticRingB.localTransform.quaternion.set(
      Math.sin(a2 * 0.5) * 0.76,
      0,
      Math.sin(a2 * 0.5) * 0.65,
      Math.cos(a2 * 0.5)
    );
    kineticRingB.updateMatrices();
  }

  setLightPreset("golden-gallery");
  updateDynamic(0, { shutterAuto: false, movingBox: false, alcoveLightOrbit: false, specularRibbonSweep: false });

  const textures: readonly Texture[] = [
    texMarbleDark.albedo, texMarbleDark.normal, texMarbleDark.orm,
    texTerrazzo.albedo, texTerrazzo.normal, texTerrazzo.orm,
    texSlate.albedo, texSlate.normal, texSlate.orm,
    texLimestone.albedo, texLimestone.normal, texLimestone.orm,
    texTerracotta.albedo, texTerracotta.normal, texTerracotta.orm,
    texWalnut.albedo, texWalnut.normal, texWalnut.orm,
    latticeMask.texture
  ];

  return {
    scene,
    textures,
    meshCount,
    lightCount: rectLights.length + spotLights.length + pointLights.length,
    bounds: { min: [-9, -0.5, -13], max: [9, 6.5, 15] },
    getSunDir: () => sunDir,
    getPreset: () => activePreset,
    setSun,
    setLampPower,
    setLightPreset,
    updateDynamic
  };
}

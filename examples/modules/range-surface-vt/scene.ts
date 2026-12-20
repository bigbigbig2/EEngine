/**
 * M1 Dedicated Proving Ground (`docs/modules/M1-surface-geometry-vt.md`).
 *
 * Open-air studio layout so pure direct sunlight + physical sky IBL + analytical key lights
 * evaluate OpenPBR 1.1 surface closures, Specular AA, linear-light sRGB mipmaps, 64-material
 * mixed `>1K` VT + `<=1K` resident Uber unification, SW-OMM (`N=3`) pine-needle MASK foliage,
 * and edge cases (mirrored scale, UV seams, coplanar micro-triangles) 1:1 against native Cycles.
 */
import {
  DrawSide,
  Mesh,
  PointLight,
  Scene,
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
import {
  buildGeometryOpacityMicromapN3,
  type SparseOpacityMicromapN3
} from "../../../engine/src/geometry/SparseOpacityMicromap.ts";
import { Sampler2D } from "../../../engine/src/texture/Sampler2D.ts";
import { TextureFilterType } from "../../../engine/src/texture/TextureFilterType.ts";

type Triple = readonly [number, number, number];

export interface M1ViewPose {
  readonly label: string;
  readonly position: Triple;
  readonly target: Triple;
}

export type M1ViewId = "openpbr" | "micro-mips" | "vt-uber" | "foliage" | "furnace" | "dynamic";

export const M1_VIEWS: Readonly<Record<M1ViewId, M1ViewPose>> = Object.freeze({
  openpbr: { label: "1. OpenPBR 1.1 12 球全闭包阵", position: [0.0, 2.05, 6.2], target: [0.0, 1.25, -0.3] },
  "micro-mips": { label: "2. Specular AA 与线性 sRGB Mipmap 墙", position: [16.0, 1.85, 5.8], target: [16.0, 1.15, -4.5] },
  "vt-uber": { label: "3. 64 材质混合 VT+常驻 Uber 墙", position: [32.0, 2.2, 6.8], target: [32.0, 2.1, -1.2] },
  foliage: { label: "4. SW-OMM 松针与 180m MASK 覆盖林", position: [-18.0, 1.8, 4.5], target: [-18.0, 1.5, -28.0] },
  furnace: { label: "5. OpenPBR 1.1 16 球白炉能量架", position: [70.0, 1.85, 6.8], target: [70.0, 1.65, 0.0] },
  dynamic: { label: "6. 60 FPS 动态推拉与材质切换", position: [-2.4, 2.15, 5.9], target: [0.6, 1.25, -0.4] }
});

export interface M1DynamicState {
  shutterAuto: boolean;
  movingBox: boolean;
  alcoveLightOrbit: boolean;
  specularRibbonSweep: boolean;
}

export const M1_DEFAULT_SUN = Object.freeze({ elevationDeg: 40, azimuthDeg: 52, intensity: 2.3 });

// ------------------------------------------------------------------------------------------- procedural textures

function makeTextureFromSampler(
  label: string,
  sampler: Sampler2D,
  srgb: boolean,
  repeat = true
): Texture {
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
  (tex as Texture & { maxAnisotropy?: number }).maxAnisotropy = 8;
  return tex;
}

/** High-contrast sRGB checkerboard exposing linear vs gamma-space mipmap darkening. */
function makeSrgbMipChecker(label: string, size: number, cells: number): Texture {
  const sampler = Sampler2D.uint8(4, size, size);
  const d = sampler.data;
  for (let y = 0; y < size; y++) {
    const cy = Math.floor((y / size) * cells);
    const band = Math.floor((y / size) * 3);
    for (let x = 0; x < size; x++) {
      const cx = Math.floor((x / size) * cells);
      const parity = (cx + cy) & 1;
      const o = (y * size + x) * 4;
      if (band === 0) {
        // Pure sRGB white/black: linear mean = 0.50 -> sRGB 188 (sRGB averaging gives 127 = 0.214!).
        const v = parity === 0 ? 255 : 0;
        d[o] = v;
        d[o + 1] = v;
        d[o + 2] = v;
      } else if (band === 1) {
        // Saturated red/green complementary checker (exposes gamma hue/luma collapse).
        d[o] = parity === 0 ? 245 : 10;
        d[o + 1] = parity === 0 ? 15 : 235;
        d[o + 2] = 20;
      } else {
        // Saturated blue/gold checker.
        d[o] = parity === 0 ? 245 : 18;
        d[o + 1] = parity === 0 ? 205 : 64;
        d[o + 2] = parity === 0 ? 24 : 248;
      }
      d[o + 3] = 255;
    }
  }
  return makeTextureFromSampler(label, sampler, true);
}

/**
 * Deterministic tileable aperiodic multi-octave C2 value-noise micro-facet normal map for Specular AA.
 * Unlike a periodic sine grating (which resonates with Cycles 128-spp Sobol sub-pixel grids into moire bands),
 * a random-phase band-limited Gaussian micro-surface crosses Nyquist cleanly along the 14 m ramp with zero
 * harmonic beat resonance while exercising both Kaplanyan screen-derivative and Toksvig mip-variance Specular AA.
 */
function makeAperiodicMicroNormalMap(label: string, size: number, slopeAmp = 0.16): Texture {
  const sampler = Sampler2D.uint8(4, size, size);
  const d = sampler.data;
  const hash01 = (ix: number, iy: number, seed: number): number => {
    let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(seed, 1442695041);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295 - 0.5;
  };
  const octaves: ReadonlyArray<readonly [number, number, number]> = [
    [512, 0.72, 11],
    [256, 0.28, 37]
  ];
  // Precompute tileable random grids so 1024x1024 synthesis runs in ~20 ms.
  const grids = octaves.map(([g, _w, seed]) => {
    const arr = new Float32Array(g * g);
    for (let y = 0; y < g; y++) {
      for (let x = 0; x < g; x++) {
        arr[y * g + x] = hash01(x, y, seed);
      }
    }
    return arr;
  });
  for (let y = 0; y < size; y++) {
    const vNorm = y / size;
    for (let x = 0; x < size; x++) {
      const uNorm = x / size;
      let gx = 0;
      let gy = 0;
      for (let oi = 0; oi < octaves.length; oi++) {
        const [g, weight] = octaves[oi]!;
        const grid = grids[oi]!;
        const fu = uNorm * g;
        const fv = vNorm * g;
        const x0 = Math.floor(fu) & (g - 1);
        const y0 = Math.floor(fv) & (g - 1);
        const x1 = (x0 + 1) & (g - 1);
        const y1 = (y0 + 1) & (g - 1);
        const tx = fu - Math.floor(fu);
        const ty = fv - Math.floor(fv);
        // C2 quintic Hermite smoothstep & exact derivative
        const sx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
        const sy = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
        const dsx = 30 * tx * tx * (tx - 1) * (tx - 1);
        const dsy = 30 * ty * ty * (ty - 1) * (ty - 1);
        const h00 = grid[y0 * g + x0]!;
        const h10 = grid[y0 * g + x1]!;
        const h01 = grid[y1 * g + x0]!;
        const h11 = grid[y1 * g + x1]!;
        const dhdu = ((h10 - h00) * (1 - sy) + (h11 - h01) * sy) * dsx;
        const dhdv = ((h01 - h00) * (1 - sx) + (h11 - h10) * sx) * dsy;
        gx += dhdu * weight * slopeAmp;
        gy += dhdv * weight * slopeAmp;
      }
      const invLen = 1 / Math.hypot(gx, gy, 1.0);
      const nx = -gx * invLen;
      const ny = -gy * invLen;
      const nz = invLen;
      const o = (y * size + x) * 4;
      d[o] = Math.round((nx * 0.5 + 0.5) * 255);
      d[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      d[o + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      d[o + 3] = 255;
    }
  }
  return makeTextureFromSampler(label, sampler, false);
}

/** High-frequency multi-octave isotropic micro-surface normal map (Gaussian-like slope NDF, zero hollow-ring grating) for Specular AA & bump verification. */
function makeHighFreqNormalMap(label: string, size: number, freq: number, slopeAmp = 0.15): Texture {
  const sampler = Sampler2D.uint8(4, size, size);
  const d = sampler.data;
  const twoPi = Math.PI * 2;
  const waves: ReadonlyArray<readonly [number, number, number, number]> = [
    [1, 0, 0.42, 0.1],
    [0, 1, 0.42, 1.3],
    [1, 1, 0.30, 2.7],
    [1, -1, 0.30, 4.1],
    [2, 1, 0.22, 0.8],
    [-1, 2, 0.22, 3.4]
  ];
  for (let y = 0; y < size; y++) {
    const v = (y / size) * freq * twoPi;
    for (let x = 0; x < size; x++) {
      const u = (x / size) * freq * twoPi;
      let gx = 0;
      let gy = 0;
      for (let w = 0; w < waves.length; w++) {
        const [ku, kv, weight, phase] = waves[w]!;
        const c = Math.cos(ku * u + kv * v + phase) * weight * slopeAmp;
        gx += c * ku;
        gy += c * kv;
      }
      const invLen = 1 / Math.hypot(gx, gy, 1.0);
      const nx = -gx * invLen;
      const ny = -gy * invLen;
      const nz = invLen;
      const o = (y * size + x) * 4;
      d[o] = Math.round((nx * 0.5 + 0.5) * 255);
      d[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      d[o + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      d[o + 3] = 255;
    }
  }
  return makeTextureFromSampler(label, sampler, false);
}

/** Procedural brick/stone albedo (`>1K` VT-tier or `<=1K` resident-tier) with crisp geometric detail. */
function makePatternAlbedo(label: string, size: number, seed: number): Texture {
  const sampler = Sampler2D.uint8(4, size, size);
  const d = sampler.data;
  const rBase = 120 + ((seed * 47) % 110);
  const gBase = 110 + ((seed * 73) % 115);
  const bBase = 105 + ((seed * 97) % 120);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    const row = Math.floor(v * 16);
    const mortarY = (v * 16 - row) < 0.07;
    for (let x = 0; x < size; x++) {
      const u = (x / size + (row & 1) * 0.0625) % 1;
      const col = Math.floor(u * 8);
      const mortarX = (u * 8 - col) < 0.05;
      const mortar = mortarX || mortarY;
      const wave = 0.88 + 0.12 * Math.sin((u * 16 + seed) * Math.PI) * Math.cos((v * 16 + seed * 0.5) * Math.PI);
      const o = (y * size + x) * 4;
      d[o] = mortar ? 68 : Math.min(255, Math.round(rBase * wave));
      d[o + 1] = mortar ? 66 : Math.min(255, Math.round(gBase * wave));
      d[o + 2] = mortar ? 64 : Math.min(255, Math.round(bBase * wave));
      d[o + 3] = 255;
    }
  }
  return makeTextureFromSampler(label, sampler, true);
}

/** Linear ORM texture (R=AO, G=Roughness, B=Metallic). */
function makePatternOrm(label: string, size: number, roughnessBase: number, metallic: number): Texture {
  const sampler = Sampler2D.uint8(4, size, size);
  const d = sampler.data;
  const mByte = Math.round(metallic * 255);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const band = Math.sin(u * Math.PI * 8) * Math.sin(v * Math.PI * 8);
      const r = Math.max(0.06, Math.min(0.96, roughnessBase + band * 0.12));
      const o = (y * size + x) * 4;
      d[o] = 242;
      d[o + 1] = Math.round(r * 255);
      d[o + 2] = mByte;
      d[o + 3] = 255;
    }
  }
  return makeTextureFromSampler(label, sampler, false);
}

/** Pine-needle cluster MASK texture (`alpha` encodes sparse crisp needles for SW-OMM N=3). */
function makePineNeedleMaskTexture(label: string, size: number): {
  readonly texture: Texture;
  readonly rgba: Uint8Array;
  readonly width: number;
  readonly height: number;
} {
  const sampler = Sampler2D.uint8(4, size, size);
  const d = sampler.data;
  for (let y = 0; y < size; y++) {
    const ny = (y + 0.5) / size; // 0 = tip, 1 = stem base
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size - 0.5;
      // Central woody twig + 4 crisp sparse pine-needle tufts (~8% opaque, ~92% empty -> >= 90% N=3 OMM skip).
      const stem = Math.abs(nx) < 0.011 && ny > 0.18 && ny < 0.92;
      let needle = false;
      for (let rib = 0; rib < 4; rib++) {
        const y0 = 0.26 + rib * 0.16;
        const side = rib % 2 === 0 ? 1 : -1;
        const dx = nx * side;
        if (dx > 0.0 && dx < 0.19 * (1 - 0.35 * Math.abs(ny - 0.5))) {
          const targetY = y0 + dx * 0.55;
          if (Math.abs(ny - targetY) < 0.006) {
            needle = true;
            break;
          }
        }
      }
      const o = (y * size + x) * 4;
      if (stem) {
        d[o] = 92;
        d[o + 1] = 66;
        d[o + 2] = 44;
        d[o + 3] = 255;
      } else if (needle) {
        const shade = 0.85 + 0.15 * (1 - ny);
        d[o] = Math.round(48 * shade);
        d[o + 1] = Math.round(126 * shade);
        d[o + 2] = Math.round(54 * shade);
        d[o + 3] = 255;
      } else {
        d[o] = 42;
        d[o + 1] = 104;
        d[o + 2] = 46;
        d[o + 3] = 0;
      }
    }
  }
  const rgba = new Uint8Array(d);
  const texture = makeTextureFromSampler(label, sampler, true, false);
  return { texture, rgba, width: size, height: size };
}

function makeConstantEnvTexture(halfValue: number): Texture {
  const sampler = Sampler2D.uint16(4, 16, 16);
  sampler.data.fill(halfValue);
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 2;
  return Texture.from(image);
}

// ------------------------------------------------------------------------------------------- geometry builders

function boxGeometry(name: string, sx: number, sy: number, sz: number, uvScale = 1): Geometry {
  const half = [sx / 2, sy / 2, sz / 2];
  const P: number[] = [], N: number[] = [], UV: number[] = [], UV1: number[] = [], I: number[] = [];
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
      const u = (a * 0.5 + 0.5) * uvScale;
      const v = (b * 0.5 + 0.5) * uvScale;
      UV.push(u, v);
      UV1.push(u * 2.0, v * 2.0);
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
  builder.addAttribute(Attribute.from(new Float32Array(UV1), 2, GeometryAttribute.Uv1));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `m1-box-${name}` }));
}

function sphereGeometry(sourceId = "m1-sphere"): Geometry {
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
  builder.name = "M1 sphere";
  builder.index = Attribute.from(new Uint32Array(I), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(P), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(N), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(UV), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId }));
}

/** Crossed pine-needle foliage card cluster with baked SW-OMM (`N=3`). */
function foliageClusterGeometry(
  sourceId: string,
  mask: { readonly rgba: Uint8Array; readonly width: number; readonly height: number }
): { readonly geometry: Geometry; readonly omm: SparseOpacityMicromapN3 } {
  const P: number[] = [], N: number[] = [], UV: number[] = [], I: number[] = [];
  const cardCount = 6;
  const grid = 4;
  const w = 0.85, h = 1.65;
  for (let k = 0; k < cardCount; k++) {
    const ang = (k / cardCount) * Math.PI;
    const tilt = ((k % 3) - 1) * 0.14;
    const cx = Math.cos(ang), cz = Math.sin(ang);
    const ox = Math.cos(ang * 2.1) * 0.25;
    const oz = Math.sin(ang * 2.1) * 0.25;
    const base = P.length / 3;
    const nx = -cz, nz = cx;
    for (let gy = 0; gy <= grid; gy++) {
      const v = gy / grid;
      const py = (1 - v) * h;
      const tx = (1 - v) * tilt;
      for (let gx = 0; gx <= grid; gx++) {
        const u = gx / grid;
        const s = (u - 0.5) * w;
        P.push(ox + cx * s + tx, py, oz + cz * s);
        N.push(nx, 0.2, nz);
        UV.push(u, v);
      }
    }
    for (let gy = 0; gy < grid; gy++) {
      for (let gx = 0; gx < grid; gx++) {
        const a = base + gy * (grid + 1) + gx;
        const b = a + 1;
        const c = a + (grid + 1);
        const d = c + 1;
        I.push(a, b, d, a, d, c);
      }
    }
  }
  const indices = new Uint32Array(I);
  const uvs = new Float32Array(UV);
  const builder = new GeometryBuilder();
  builder.name = "M1 SW-OMM pine foliage cluster";
  builder.index = Attribute.from(indices, 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(P), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(N), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(uvs, 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  const geometry = new Geometry(builder.toSourceGeometry({ sourceId }));
  const omm = buildGeometryOpacityMicromapN3({
    indices,
    uvs,
    alphaSource: {
      width: mask.width,
      height: mask.height,
      data: mask.rgba,
      stride: 4,
      alphaOffset: 3
    },
    alphaCutoff: 0.5,
    isAlphaTested: true
  });
  geometry.opacityMicromap = omm;
  return { geometry, omm };
}

/** Edge-case plate containing a UV seam split and sub-millimeter coplanar micro-triangles. */
function edgeCasePlateGeometry(sourceId: string): Geometry {
  const P: number[] = [], N: number[] = [], UV: number[] = [], I: number[] = [];
  const quads = 12;
  for (let q = 0; q < quads; q++) {
    const x0 = -0.9 + (q / quads) * 1.8;
    const x1 = -0.9 + ((q + 1) / quads) * 1.8;
    const base = P.length / 3;
    const u0 = q % 2 === 0 ? 0.0 : 0.75;
    const u1 = q % 2 === 0 ? 0.25 : 1.0;
    P.push(x0, 0, 0, x1, 0, 0, x1, 0.9, 0, x0, 0.9, 0);
    for (let k = 0; k < 4; k++) N.push(0, 0, 1);
    UV.push(u0, 1, u1, 1, u1, 0, u0, 0);
    I.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  // Inject 4 tiny micro-triangles on the upper rim to stress sub-pixel Early-Z / provoking guards.
  for (let m = 0; m < 4; m++) {
    const x = -0.3 + m * 0.2;
    const base = P.length / 3;
    P.push(x, 0.91, 0, x + 0.002, 0.91, 0, x + 0.001, 0.912, 0);
    for (let k = 0; k < 3; k++) N.push(0, 0, 1);
    UV.push(0.5, 0.5, 0.51, 0.5, 0.505, 0.51);
    I.push(base, base + 1, base + 2);
  }
  const builder = new GeometryBuilder();
  builder.name = "M1 edge-case UV-seam + micro-tri plate";
  builder.index = Attribute.from(new Uint32Array(I), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(P), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(N), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(UV), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId }));
}

interface M1MatSpec {
  readonly color: Triple;
  readonly roughness: number;
  readonly metallic?: number;
  readonly diffuseRoughness?: number;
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
  readonly specularFactor?: number;
  readonly specularColor?: Triple;
  readonly albedo?: Texture;
  readonly normal?: Texture;
  readonly orm?: Texture;
  readonly uvScale?: readonly [number, number];
  readonly alphaCutoff?: number;
  readonly doubleSided?: boolean;
}

function makeMat(name: string, s: M1MatSpec): StandardMaterial {
  const m = new StandardMaterial();
  m.name = name;
  m.diffuse_color.set(s.color[0], s.color[1], s.color[2], 1);
  m.roughness_factor = s.roughness;
  m.metallic_factor = s.metallic ?? 0;
  if (s.diffuseRoughness !== undefined) m.diffuse_roughness_factor = s.diffuseRoughness;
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
  if (s.specularFactor !== undefined) m.specular_factor = s.specularFactor;
  if (s.specularColor) m.specular_color_factor.set(s.specularColor[0], s.specularColor[1], s.specularColor[2], 1);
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
  if (s.doubleSided) {
    m.draw_side = DrawSide.Double;
  }
  return m;
}

export function createM1SurfaceVtScene() {
  const scene = new Scene();
  const sphere = sphereGeometry("m1-main-sphere");
  const tileBox = boxGeometry("m1-wall-tile", 0.72, 0.44, 0.08, 1);

  // Synthesize procedural textures covering sRGB mipmaps, high-freq Specular AA, >1K VT-class & <=1K resident mixes, and SW-OMM pine needles.
  const srgbMipChecker = makeSrgbMipChecker("M1 sRGB Mip Checker", 1024, 64);
  const specAaNormal = makeAperiodicMicroNormalMap("M1 SpecularAA Micro-Ridge Normal", 1024, 0.16);
  const vtAlbedoA = makePatternAlbedo("M1 VT-Class 2K Albedo A", 2048, 1);
  const vtAlbedoB = makePatternAlbedo("M1 VT-Class 2K Albedo B", 2048, 2);
  const vtNormal = makeHighFreqNormalMap("M1 VT-Class 2K Normal", 2048, 24, 0.10);
  const vtOrm = makePatternOrm("M1 VT-Class 2K ORM", 2048, 0.36, 0.0);
  const resAlbedos = Array.from({ length: 4 }, (_, i) => makePatternAlbedo(`M1 Resident 256 Albedo ${i}`, 256, 10 + i));
  const resNormal = makeHighFreqNormalMap("M1 Resident 256 Normal", 256, 8, 0.10);
  const resOrmDielectric = makePatternOrm("M1 Resident 256 ORM Dielectric", 256, 0.45, 0.0);
  const resOrmMetal = makePatternOrm("M1 Resident 256 ORM Metal", 256, 0.24, 1.0);
  const pineMask = makePineNeedleMaskTexture("M1 SW-OMM Pine Needle Mask", 256);

  const neutralEnv = makeConstantEnvTexture(0x2d1f);
  const furnaceEnv = makeConstantEnvTexture(0x3c00);

  let meshCount = 0;
  const addBox = (
    name: string,
    size: Triple,
    center: Triple,
    mat: StandardMaterial,
    yawDeg = 0,
    castShadow = true,
    scale: Triple = [1, 1, 1]
  ): Mesh => {
    const mesh = Mesh.from(boxGeometry(name, size[0], size[1], size[2]), mat);
    mesh.name = name;
    mesh.position.set(center[0], center[1], center[2]);
    if (yawDeg) {
      const h = (yawDeg * Math.PI) / 360;
      mesh.localTransform.quaternion.set(0, Math.sin(h), 0, Math.cos(h));
    }
    mesh.localTransform.scale.set(scale[0], scale[1], scale[2]);
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    mesh.updateMatrices();
    scene.add(mesh);
    meshCount++;
    return mesh;
  };

  const addSphere = (name: string, radius: number, center: Triple, mat: StandardMaterial, castShadow = true): Mesh => {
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

  // ---------------- Open-air dark neutral terrace (extends smoothly past 180 m pine line; leaves Zone 5 furnace at x=70 isolated)
  const terraceMat = makeMat("M1 Neutral Stone Terrace", { color: [0.22, 0.22, 0.23], roughness: 0.86 });
  addBox("M1 Studio Terrace", [104, 0.2, 360], [8, -0.1, -156], terraceMat, 0, false);

  // ---------------- Zone 1: OpenPBR 1.1 12-sphere full-closure matrix (centered at x = 0)
  const openPbrSpecs: ReadonlyArray<readonly [string, Triple, M1MatSpec]> = [
    // Front-lower row (y = 0.65, z = 0.35)
    ["OpenPBR EON Rough Plaster", [-3.0, 0.65, 0.35], { color: [0.78, 0.74, 0.68], roughness: 0.92, diffuseRoughness: 1.0 }],
    ["OpenPBR Lambert Plaster Ref", [-1.8, 0.65, 0.35], { color: [0.78, 0.74, 0.68], roughness: 0.92, diffuseRoughness: 0.0 }],
    ["OpenPBR F82-Tint Gold", [-0.6, 0.65, 0.35], { color: [1.0, 0.78, 0.34], roughness: 0.22, metallic: 1.0, f82Tint: [1.0, 0.92, 0.74] }],
    ["OpenPBR F82-Tint Copper", [0.6, 0.65, 0.35], { color: [0.95, 0.64, 0.54], roughness: 0.28, metallic: 1.0, f82Tint: [0.99, 0.84, 0.76] }],
    ["OpenPBR Thin-Film Iridescent", [1.8, 0.65, 0.35], { color: [0.20, 0.24, 0.30], roughness: 0.14, thinFilmWeight: 1.0, thinFilmThicknessNm: 440, thinFilmIor: 1.38 }],
    ["OpenPBR Anisotropic Brushed Steel", [3.0, 0.65, 0.35], { color: [0.86, 0.87, 0.89], roughness: 0.26, metallic: 1.0, anisotropy: 0.82, anisotropyRotation: 0.15 }],
    // Back-upper row (y = 1.72, z = -0.85)
    ["OpenPBR Coat Candy Red", [-3.0, 1.72, -0.85], { color: [0.62, 0.06, 0.05], roughness: 0.45, metallic: 0.15, clearcoat: 1.0, clearcoatRoughness: 0.05, coatDarkening: 0.0, coatIor: 1.65, coatTint: [1.0, 0.86, 0.72] }],
    ["OpenPBR Coat Amber Lacquer", [-1.8, 1.72, -0.85], { color: [0.52, 0.34, 0.18], roughness: 0.55, clearcoat: 1.0, clearcoatRoughness: 0.08, coatDarkening: 0.0, coatIor: 1.55, coatTint: [0.98, 0.82, 0.52] }],
    ["OpenPBR Fuzz Crimson Velvet", [-0.6, 1.72, -0.85], { color: [0.38, 0.05, 0.08], roughness: 0.85, fuzzWeight: 0.85, fuzzRoughness: 0.42, fuzzColor: [1.0, 0.78, 0.84] }],
    ["OpenPBR Fuzz Teal Microfiber", [0.6, 1.72, -0.85], { color: [0.06, 0.34, 0.38], roughness: 0.88, fuzzWeight: 0.90, fuzzRoughness: 0.50, fuzzColor: [0.76, 0.98, 1.0] }],
    ["OpenPBR Dielectric KHR Specular", [1.8, 1.72, -0.85], { color: [0.24, 0.26, 0.30], roughness: 0.18, specularFactor: 0.35, specularColor: [0.60, 0.85, 1.0] }],
    ["OpenPBR Metal Ignores KHR Spec", [3.0, 1.72, -0.85], { color: [0.88, 0.89, 0.91], roughness: 0.20, metallic: 1.0, specularFactor: 0.0, specularColor: [0.1, 0.1, 0.1] }]
  ];
  for (const [label, pos, spec] of openPbrSpecs) {
    addSphere(label, 0.44, pos, makeMat(label, spec));
  }

  // Dynamic rigid body for 60 FPS motion test
  const movingBoxMesh = addBox(
    "M1 Dynamic Calibration Block",
    [0.7, 0.9, 0.7],
    [-4.1, 0.45, 0.9],
    makeMat("M1 Dynamic Cobalt", { color: [0.12, 0.32, 0.78], roughness: 0.35, clearcoat: 0.8, clearcoatRoughness: 0.06 })
  );

  // ---------------- Zone 2: Specular AA + Linear sRGB Mipmap Degradation Wall + Edge Cases (centered at x = 16)
  const specAaMat = makeMat("M1 Specular AA Micro-Ridge Metal", {
    color: [0.88, 0.86, 0.82],
    roughness: 0.14,
    metallic: 0.95,
    normal: specAaNormal,
    uvScale: [4, 16]
  });
  addBox("M1 Specular AA Ramp", [3.2, 0.08, 14.0], [14.1, 0.04, -4.5], specAaMat, 0, false);

  const mipWallMat = makeMat("M1 Linear sRGB Mipmap Wall", {
    color: [1, 1, 1],
    roughness: 0.85,
    albedo: srgbMipChecker,
    uvScale: [1, 1]
  });
  addBox("M1 sRGB Mip Wall Near", [3.4, 2.8, 0.12], [17.8, 1.4, -1.2], mipWallMat, -12, true);
  addBox("M1 sRGB Mip Wall Far", [3.8, 3.0, 0.12], [17.8, 1.5, -10.5], mipWallMat, -12, true);

  // Edge cases: mirrored scale (-1, 1, 1) UV-seam & coplanar micro-triangle plate (double-sided so VSM & CWBVH-8 & Cycles agree on shadow)
  const edgeMat = makeMat("M1 Edge Case Mirrored UV Seam", {
    color: [0.85, 0.82, 0.76],
    roughness: 0.25,
    albedo: resAlbedos[0],
    normal: resNormal,
    doubleSided: true
  });
  const edgeMesh = Mesh.from(edgeCasePlateGeometry("m1-edge-case-plate"), edgeMat);
  edgeMesh.name = "M1 Mirrored Edge-Case Plate";
  edgeMesh.position.set(15.9, 0.9, 1.2);
  edgeMesh.localTransform.scale.set(-1, 1, 1); // negative determinant mirrored scale
  edgeMesh.updateMatrices();
  scene.add(edgeMesh);
  meshCount++;

  // ---------------- Zone 3: 64-Material Mixed `>1K` VT + `<=1K` Resident Uber Wall (centered at x = 32)
  const wallMaterials: StandardMaterial[] = [];
  for (let i = 0; i < 64; i++) {
    const col = i % 8;
    const row = Math.floor(i / 8);
    const useVtAlbedo = (i & 1) === 0;
    const useVtNormal = (i & 2) === 0;
    const useVtOrm = (i & 4) === 0;
    const isMetal = (i & 8) !== 0;
    const hueShift = i / 64;
    const mat = makeMat(`M1 Mixed Uber Mat ${i}`, {
      color: [
        0.55 + 0.4 * Math.sin(hueShift * Math.PI * 2),
        0.55 + 0.4 * Math.sin((hueShift + 0.33) * Math.PI * 2),
        0.55 + 0.4 * Math.sin((hueShift + 0.66) * Math.PI * 2)
      ],
      roughness: 0.15 + (col / 7) * 0.75,
      metallic: isMetal ? 0.9 : 0.0,
      albedo: useVtAlbedo ? (i % 4 === 0 ? vtAlbedoA : vtAlbedoB) : resAlbedos[i % resAlbedos.length],
      normal: useVtNormal ? vtNormal : resNormal,
      orm: useVtOrm ? vtOrm : (isMetal ? resOrmMetal : resOrmDielectric),
      uvScale: [(col % 2) + 1, (row % 2) + 1],
      clearcoat: row >= 6 ? 0.8 : 0.0,
      clearcoatRoughness: 0.08,
      fuzzWeight: row === 0 ? 0.6 : 0.0
    });
    wallMaterials.push(mat);
    const tile = Mesh.from(tileBox, mat);
    tile.name = `M1 Uber Tile ${i}`;
    tile.position.set(32.0 + (col - 3.5) * 0.78, 0.55 + row * 0.50, -1.2);
    tile.castShadow = true;
    tile.receiveShadow = true;
    tile.updateMatrices();
    scene.add(tile);
    meshCount++;
  }

  // ---------------- Zone 4: SW-OMM (`N=3`) Pine-Needle MASK Foliage Line (4 m .. 180 m, x = -18)
  const { geometry: foliageGeo, omm: foliageOmm } = foliageClusterGeometry("m1-sw-omm-pine", pineMask);
  const foliageMat = makeMat("M1 SW-OMM Pine Needle MASK", {
    color: [1, 1, 1],
    roughness: 0.68,
    albedo: pineMask.texture,
    alphaCutoff: 0.5,
    doubleSided: true
  });
  const foliageDistances = [-4, -12, -25, -50, -80, -120, -180];
  let foliageMeshCount = 0;
  for (let dIdx = 0; dIdx < foliageDistances.length; dIdx++) {
    const z = foliageDistances[dIdx]!;
    for (let s = -1; s <= 1; s++) {
      const f = Mesh.from(foliageGeo, foliageMat);
      f.name = `M1 Pine Cluster d=${-z}m #${s + 1}`;
      f.position.set(-18.0 + s * 1.4, 0, z);
      const scale = 1.0 + dIdx * 0.18;
      f.localTransform.scale.set(scale, scale, scale);
      f.castShadow = true;
      f.receiveShadow = true;
      f.updateMatrices();
      scene.add(f);
      meshCount++;
      foliageMeshCount++;
    }
  }

  // ---------------- Zone 5: Isolated 16-Sphere Full OpenPBR 1.1 White Furnace Rack (x = 70, zero occluders)
  const furnaceR = [0.05, 0.2, 0.4, 0.65, 0.9] as const;
  furnaceR.forEach((r, i) => {
    const x = 70.0 + (i - 2) * 1.05;
    addSphere(`Furnace Dielectric r=${r}`, 0.36, [x, 2.65, 0], makeMat(`Furnace Dielectric r=${r}`, { color: [1, 1, 1], roughness: r, metallic: 0 }), false);
    addSphere(`Furnace Metal r=${r}`, 0.36, [x, 1.75, 0], makeMat(`Furnace Metal r=${r}`, { color: [1, 1, 1], roughness: r, metallic: 1 }), false);
  });
  const openPbrFurnace: ReadonlyArray<readonly [string, M1MatSpec]> = [
    ["Furnace EON", { color: [1, 1, 1], roughness: 0.9, diffuseRoughness: 1.0 }],
    ["Furnace F82-Tint", { color: [1, 1, 1], roughness: 0.25, metallic: 1.0, f82Tint: [1, 1, 1] }],
    ["Furnace Thin-Film", { color: [1, 1, 1], roughness: 0.15, thinFilmWeight: 1.0, thinFilmThicknessNm: 450, thinFilmIor: 1.38 }],
    ["Furnace Coat", { color: [1, 1, 1], roughness: 0.45, clearcoat: 1.0, clearcoatRoughness: 0.08, coatDarkening: 1.0, coatIor: 1.6, coatTint: [1, 1, 1] }],
    ["Furnace Fuzz", { color: [1, 1, 1], roughness: 0.8, fuzzWeight: 0.85, fuzzRoughness: 0.5, fuzzColor: [1, 1, 1] }],
    ["Furnace Anisotropy", { color: [1, 1, 1], roughness: 0.3, metallic: 1.0, anisotropy: 0.85, anisotropyRotation: 0.2 }]
  ];
  openPbrFurnace.forEach(([label, spec], i) => {
    const x = 70.0 + (i - 2.5) * 1.02;
    addSphere(label, 0.36, [x, 0.85, 0], makeMat(label, spec), false);
  });

  // ---------------- Analytical fill/rim point light (for OpenPBR grazing highlights)
  const keyPoint = new PointLight();
  keyPoint.name = "M1 Grazing Key Point";
  keyPoint.color.set(1.0, 0.94, 0.86, 1);
  keyPoint.intensity = 45;
  keyPoint.distance = 0;
  keyPoint.radius = 0.08;
  keyPoint.localTransform.position.set(-2.8, 2.9, 2.6);
  keyPoint.updateMatrices();
  scene.add(keyPoint);

  let sunDir: [number, number, number] = [0, 1, 0];
  let activePreset: "physical" | "authored" | "furnace" = "physical";
  let wallToggleCount = 0;

  function setSun(elevationDeg: number, azimuthDeg: number, intensity: number = M1_DEFAULT_SUN.intensity): void {
    const e = (elevationDeg * Math.PI) / 180;
    const a = (azimuthDeg * Math.PI) / 180;
    sunDir = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
    if (activePreset === "furnace") {
      scene.physical_environment.setSolarEnabled(false);
      return;
    }
    scene.physical_environment.setSolarEnabled(intensity > 0.001);
    if (activePreset === "authored") {
      scene.physical_environment.setSun(sunDir, [intensity * 2.1, intensity * 2.05, intensity * 1.98]);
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
      keyPoint.intensity = 0;
      return;
    }
    keyPoint.intensity = 45;
    if (preset === "authored") {
      activePreset = "authored";
      scene.lights.environment = neutralEnv;
      scene.physical_environment.setSource("authored");
      setSun(M1_DEFAULT_SUN.elevationDeg, M1_DEFAULT_SUN.azimuthDeg, 1.6);
    } else {
      activePreset = "physical";
      scene.lights.environment = neutralEnv;
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSkyIblScale(1);
      setSun(M1_DEFAULT_SUN.elevationDeg, M1_DEFAULT_SUN.azimuthDeg, M1_DEFAULT_SUN.intensity);
    }
  }

  function toggleMaterialWall(): number {
    wallToggleCount++;
    const phase = wallToggleCount % 2;
    for (let i = 0; i < wallMaterials.length; i++) {
      const m = wallMaterials[i]!;
      m.roughness_factor = phase === 0 ? 0.15 + ((i % 8) / 7) * 0.75 : 0.90 - ((i % 8) / 7) * 0.75;
    }
    return wallToggleCount;
  }

  function updateDynamic(motionSeconds: number, state: M1DynamicState): void {
    const bx = state.movingBox ? -4.1 + Math.sin(motionSeconds * 2.0) * 1.1 : -4.1;
    const bz = state.movingBox ? 0.9 + (1 - Math.cos(motionSeconds * 1.6)) * 0.6 : 0.9;
    const yaw = state.movingBox ? Math.sin(motionSeconds * 1.4) * 0.45 : 0;
    movingBoxMesh.position.set(bx, 0.45, bz);
    movingBoxMesh.localTransform.quaternion.set(0, Math.sin(yaw * 0.5), 0, Math.cos(yaw * 0.5));
    movingBoxMesh.updateMatrices();

    const lx = state.alcoveLightOrbit ? 0.0 - Math.cos(motionSeconds * 2.4) * 2.8 : -2.8;
    const lz = state.alcoveLightOrbit ? 0.4 + Math.sin(motionSeconds * 2.4) * 2.2 : 2.6;
    keyPoint.localTransform.position.set(lx, 2.9, lz);
    keyPoint.updateMatrices();
  }

  setLightPreset("physical");

  const textures: Record<string, Texture> = {
    srgbMipChecker,
    specAaNormal,
    vtAlbedoA,
    vtAlbedoB,
    vtNormal,
    vtOrm,
    resNormal,
    resOrmDielectric,
    resOrmMetal,
    pineMask: pineMask.texture
  };
  resAlbedos.forEach((t, i) => {
    textures[`resAlbedo${i}`] = t;
  });

  return {
    scene,
    meshCount,
    foliageMeshCount,
    foliageOmm,
    wallMaterialCount: wallMaterials.length,
    bounds: { min: [-28, -0.2, -185] as [number, number, number], max: [76, 6, 16] as [number, number, number] },
    textures,
    getSunDir: () => sunDir,
    setSun,
    setLightPreset,
    toggleMaterialWall,
    updateDynamic
  };
}

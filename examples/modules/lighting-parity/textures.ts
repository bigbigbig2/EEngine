/**
 * Procedural textures for the lighting-parity range. Every texture is generated in memory (raw uint8 RGBA),
 * so the T1 exporter can read the exact texels the engine samples and hand them to Cycles.
 * Conventions: albedo / emissive in sRGB (color_space 1), data maps (normal, ORM) linear (color_space 0).
 * Normal maps are tangent space, Y+ (glTF), encoded n * 0.5 + 0.5. ORM follows glTF: R occlusion (kept 1:
 * the engine applies occlusion to indirect light only and Cycles has no equivalent input), G roughness, B metallic.
 */
import { Texture, TextureImage } from "../../../engine/src/index.ts";
import { Sampler2D } from "../../../engine/src/texture/Sampler2D.ts";
import { TextureFilterType } from "../../../engine/src/texture/TextureFilterType.ts";

type Rgba = readonly [number, number, number, number];

function hash2(x: number, y: number, seed = 0): number {
  let h = (x * 374761393 + y * 668265263 + seed * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function valueNoise(x: number, y: number, seed: number): number {
  const xi = Math.floor(x), yi = Math.floor(y);
  const fx = x - xi, fy = y - yi;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const a = hash2(xi, yi, seed), b = hash2(xi + 1, yi, seed), c = hash2(xi, yi + 1, seed), d = hash2(xi + 1, yi + 1, seed);
  return (a + (b - a) * sx) * (1 - sy) + (c + (d - c) * sx) * sy;
}

function fbm(x: number, y: number, seed: number, octaves = 4): number {
  let v = 0, a = 0.5, f = 1;
  for (let i = 0; i < octaves; i++) {
    v += a * valueNoise(x * f, y * f, seed + i * 17);
    a *= 0.5;
    f *= 2;
  }
  return v;
}

function makeTexture(label: string, size: number, colorSpace: 0 | 1, texel: (u: number, v: number, x: number, y: number) => Rgba): Texture {
  const sampler = Sampler2D.uint8(4, size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const c = texel((x + 0.5) / size, (y + 0.5) / size, x, y);
      const o = (y * size + x) * 4;
      for (let k = 0; k < 4; k++) sampler.data[o + k] = Math.max(0, Math.min(255, Math.round(c[k]! * 255)));
    }
  }
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = colorSpace;
  const texture = Texture.from(image);
  texture.label = label;
  texture.wrapS = 1;
  texture.wrapT = 1;
  texture.minFilter = TextureFilterType.Linear;
  texture.magFilter = TextureFilterType.Linear;
  texture.mipmapFilter = TextureFilterType.Linear;
  return texture;
}

/** Tangent-space normal map from a periodic height function h(u, v) in [0, 1]; `depth` is the relief in tile units. */
function normalFromHeight(label: string, size: number, height: (u: number, v: number) => number, depth: number): Texture {
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) h[y * size + x] = height((x + 0.5) / size, (y + 0.5) / size);
  const at = (x: number, y: number) => h[((y + size) % size) * size + ((x + size) % size)]!;
  return makeTexture(label, size, 0, (_u, _v, x, y) => {
    const dx = ((at(x + 1, y) - at(x - 1, y)) * size * depth) / 2;
    const dy = ((at(x, y + 1) - at(x, y - 1)) * size * depth) / 2;
    // +v runs down the image; glTF tangent-space +Y points towards -v.
    let nx = -dx, ny = dy, nz = 1;
    const l = Math.hypot(nx, ny, nz);
    nx /= l; ny /= l; nz /= l;
    return [nx * 0.5 + 0.5, ny * 0.5 + 0.5, nz * 0.5 + 0.5, 1];
  });
}

// ---------------------------------------------------------------- brick (1 m tile: 4 bricks x 8 courses)
const BRICK_COLS = 4, BRICK_ROWS = 8, MORTAR = 0.012;
function brickCell(u: number, v: number) {
  const row = Math.floor(v * BRICK_ROWS);
  const shift = row % 2 ? 0.5 / BRICK_COLS : 0;
  const uu = (((u + shift) % 1) + 1) % 1;
  const col = Math.floor(uu * BRICK_COLS);
  const fu = uu * BRICK_COLS - col, fv = v * BRICK_ROWS - row;
  const mu = MORTAR * BRICK_COLS, mv = MORTAR * BRICK_ROWS;
  const edge = Math.min(fu / mu, (1 - fu) / mu, fv / mv, (1 - fv) / mv);
  return { row, col, edge };
}
function brickHeight(u: number, v: number): number {
  const { edge } = brickCell(u, v);
  const bevel = Math.max(0, Math.min(1, (edge - 1) / 1.2));
  return bevel * (0.9 + 0.1 * fbm(u * 24, v * 24, 3));
}

export interface ParityTextures {
  brickAlbedo: Texture;
  brickNormal: Texture;
  brickOrm: Texture;
  woodAlbedo: Texture;
  woodNormal: Texture;
  woodOrm: Texture;
  tileAlbedo: Texture;
  tileNormal: Texture;
  tileOrm: Texture;
  signEmissive: Texture;
  checkerAlbedo: Texture;
}

export function createParityTextures(): ParityTextures {
  const brickAlbedo = makeTexture("Brick albedo", 512, 1, (u, v) => {
    const { row, col, edge } = brickCell(u, v);
    if (edge < 1) {
      const m = 0.62 + 0.06 * fbm(u * 64, v * 64, 9);
      return [m, m * 0.98, m * 0.94, 1];
    }
    const t = hash2(col + row * 7, row, 1);
    const n = fbm(u * 40, v * 40, 5);
    const base: [number, number, number] = [0.55 + 0.15 * t, 0.24 + 0.08 * t, 0.17 + 0.05 * t];
    return [base[0] * (0.82 + 0.3 * n), base[1] * (0.82 + 0.3 * n), base[2] * (0.82 + 0.3 * n), 1];
  });
  const brickNormal = normalFromHeight("Brick normal", 512, brickHeight, 0.012);
  const brickOrm = makeTexture("Brick ORM", 256, 0, (u, v) => {
    const { edge } = brickCell(u, v);
    return [1, edge < 1 ? 0.95 : 0.78 + 0.1 * fbm(u * 30, v * 30, 11), 0, 1];
  });

  // ---------------------------------------------------------- wood planks (1 m tile: 6 planks)
  const PLANKS = 6;
  const plank = (u: number, v: number) => {
    const p = Math.floor(u * PLANKS);
    const fu = u * PLANKS - p;
    const off = hash2(p, 0, 21);
    const seam = (((v + off) % 0.5) + 0.5) % 0.5;
    return { p, fu, seam, gap: fu < 0.012 || fu > 0.988 || seam < 0.004 };
  };
  const woodAlbedo = makeTexture("Wood albedo", 512, 1, (u, v) => {
    const { p, fu, gap } = plank(u, v);
    if (gap) return [0.12, 0.08, 0.05, 1];
    const tint = hash2(p, 3, 7);
    const grain = 0.5 + 0.5 * Math.sin((fu * 9 + 3.0 * fbm(fu * 3, v * 1.5 + p, 13)) * Math.PI * 2);
    const k = 0.75 + 0.25 * grain;
    return [(0.46 + 0.12 * tint) * k, (0.29 + 0.07 * tint) * k, (0.16 + 0.04 * tint) * k, 1];
  });
  const woodNormal = normalFromHeight("Wood normal", 512, (u, v) => (plank(u, v).gap ? 0 : 1 - 0.15 * fbm(u * 60, v * 8, 4)), 0.004);
  const woodOrm = makeTexture("Wood ORM", 256, 0, (u, v) => {
    const { p, gap } = plank(u, v);
    return [1, gap ? 0.9 : 0.38 + 0.18 * hash2(p, 5, 2) + 0.08 * fbm(u * 20, v * 4, 8), 0, 1];
  });

  // ---------------------------------------------------------- polished tiles (1 m tile: 2 x 2 marble squares)
  const tileCell = (u: number, v: number) => {
    const cx = Math.floor(u * 2), cy = Math.floor(v * 2);
    const fu = u * 2 - cx, fv = v * 2 - cy;
    return { dark: (cx + cy) % 2 === 1, grout: Math.min(fu, 1 - fu, fv, 1 - fv) < 0.008 };
  };
  const tileAlbedo = makeTexture("Tile albedo", 512, 1, (u, v) => {
    const { dark, grout } = tileCell(u, v);
    if (grout) return [0.35, 0.34, 0.32, 1];
    const vein = Math.pow(Math.abs(Math.sin((u * 3 + 2 * fbm(u * 4, v * 4, 31)) * Math.PI)), 12);
    return dark ? [0.06 + 0.1 * vein, 0.065 + 0.1 * vein, 0.07 + 0.1 * vein, 1] : [0.82 - 0.25 * vein, 0.8 - 0.25 * vein, 0.77 - 0.25 * vein, 1];
  });
  const tileNormal = normalFromHeight("Tile normal", 512, (u, v) => (tileCell(u, v).grout ? 0 : 1), 0.002);
  const tileOrm = makeTexture("Tile ORM", 256, 0, (u, v) => {
    const { dark, grout } = tileCell(u, v);
    return [1, grout ? 0.85 : dark ? 0.16 : 0.1, 0, 1];
  });

  // ---------------------------------------------------------- emissive sign (stripes + arrow)
  const signEmissive = makeTexture("Sign emissive", 256, 1, (u, v) => {
    const border = u < 0.04 || u > 0.96 || v < 0.1 || v > 0.9;
    const arrow = Math.abs(v - 0.5) < 0.42 - Math.abs(u - 0.75) * 1.4 && u > 0.55;
    const bars = u < 0.5 && u > 0.1 && Math.floor(v * 6) % 2 === 1 && v > 0.2 && v < 0.8;
    const on = border || arrow || bars;
    return on ? [0.2, 1, 0.45, 1] : [0.02, 0.05, 0.03, 1];
  });

  const checkerAlbedo = makeTexture("Checker albedo", 256, 1, (u, v) => {
    const c = (Math.floor(u * 8) + Math.floor(v * 4)) % 2;
    return c ? [0.85, 0.85, 0.82, 1] : [0.15, 0.32, 0.6, 1];
  });

  return { brickAlbedo, brickNormal, brickOrm, woodAlbedo, woodNormal, woodOrm, tileAlbedo, tileNormal, tileOrm, signEmissive, checkerAlbedo };
}

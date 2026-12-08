/**
 * Deterministic Terrain Math, SplitMix64 Hashing & 3D Perlin Noise.
 *
 * Ported from WickedEngine (`wiNoise.h`, MIT License, rev `6c5d0e61`) for shared use
 * across offline terrain synthesis and live browser Channel-B GroundCover scatter.
 */

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function saturate(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

export function inverseLerp(a, b, v) {
  const denom = b - a;
  return Math.abs(denom) > 1e-8 ? (v - a) / denom : 0;
}

export function smoothstep(edge0, edge1, x) {
  const t = saturate(inverseLerp(edge0, edge1, x));
  return t * t * (3 - 2 * t);
}

export function pow8(x) {
  const x2 = x * x;
  const x4 = x2 * x2;
  return x4 * x4;
}

export function weightNorm4(w) {
  const sum = w[0] + w[1] + w[2] + w[3];
  if (sum > 1e-8) {
    const inv = 1 / sum;
    w[0] *= inv;
    w[1] *= inv;
    w[2] *= inv;
    w[3] *= inv;
  } else {
    w[0] = 1;
    w[1] = 0;
    w[2] = 0;
    w[3] = 0;
  }
  return w;
}

const MASK64 = 0xffffffffffffffffn;
const SM_ADD = 0x9e3779b97f4a7c15n;
const SM_MUL1 = 0xbf58476d1ce4e5b9n;
const SM_MUL2 = 0x94d049bb133111ebn;

export function mixHash64(x) {
  let h = (x + SM_ADD) & MASK64;
  h = ((h ^ (h >> 30n)) * SM_MUL1) & MASK64;
  h = ((h ^ (h >> 27n)) * SM_MUL2) & MASK64;
  return (h ^ (h >> 31n)) & MASK64;
}

export function hashU01(h) {
  return Number((h >> 40n) & 0xffffffn) * (1 / 16777216);
}

function u32Big(n) {
  return BigInt(n >>> 0);
}

/** Deterministic 3D Perlin noise (`WickedEngine/wiNoise.h::Perlin`). */
export class WickedPerlinNoise {
  constructor(seed = 0) {
    this.state = new Uint8Array(256);
    this.init(seed);
  }

  init(seed) {
    let s = u32Big(seed);
    for (let i = 0; i < 256; i++) {
      s = mixHash64(s);
      this.state[i] = Number(s & 0xffn);
    }
  }

  static fade(t) {
    return t * t * t * (t * (t * 6 - 15) + 10);
  }

  static grad(hash, x, y, z) {
    const h = hash & 15;
    const u = h < 8 ? x : y;
    const v = h < 4 ? y : h === 12 || h === 14 ? x : z;
    return ((h & 1) === 0 ? u : -u) + ((h & 2) === 0 ? v : -v);
  }

  compute1(x, y, z) {
    const _x = Math.floor(x);
    const _y = Math.floor(y);
    const _z = Math.floor(z);

    const ix = _x & 255;
    const iy = _y & 255;
    const iz = _z & 255;

    const fx = x - _x;
    const fy = y - _y;
    const fz = z - _z;

    const u = WickedPerlinNoise.fade(fx);
    const v = WickedPerlinNoise.fade(fy);
    const w = WickedPerlinNoise.fade(fz);

    const st = this.state;
    const A = (st[ix] + iy) & 255;
    const B = (st[(ix + 1) & 255] + iy) & 255;

    const AA = (st[A] + iz) & 255;
    const AB = (st[(A + 1) & 255] + iz) & 255;

    const BA = (st[B] + iz) & 255;
    const BB = (st[(B + 1) & 255] + iz) & 255;

    const p0 = WickedPerlinNoise.grad(st[AA], fx, fy, fz);
    const p1 = WickedPerlinNoise.grad(st[BA], fx - 1, fy, fz);
    const p2 = WickedPerlinNoise.grad(st[AB], fx, fy - 1, fz);
    const p3 = WickedPerlinNoise.grad(st[BB], fx - 1, fy - 1, fz);
    const p4 = WickedPerlinNoise.grad(st[(AA + 1) & 255], fx, fy, fz - 1);
    const p5 = WickedPerlinNoise.grad(st[(BA + 1) & 255], fx - 1, fy, fz - 1);
    const p6 = WickedPerlinNoise.grad(st[(AB + 1) & 255], fx, fy - 1, fz - 1);
    const p7 = WickedPerlinNoise.grad(st[(BB + 1) & 255], fx - 1, fy - 1, fz - 1);

    const q0 = lerp(p0, p1, u);
    const q1 = lerp(p2, p3, u);
    const q2 = lerp(p4, p5, u);
    const q3 = lerp(p6, p7, u);

    const r0 = lerp(q0, q1, v);
    const r1 = lerp(q2, q3, v);
    return lerp(r0, r1, w);
  }

  compute(x, y, z, octaves = 6, persistence = 0.5) {
    let result = 0;
    let amplitude = 1;
    let sx = x;
    let sy = y;
    let sz = z;
    for (let i = 0; i < octaves; i++) {
      result += this.compute1(sx, sy, sz) * amplitude;
      sx *= 2;
      sy *= 2;
      sz *= 2;
      amplitude *= persistence;
    }
    return result;
  }
}

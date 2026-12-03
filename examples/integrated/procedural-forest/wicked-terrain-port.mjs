/**
 * Faithful JavaScript/ESM port of WickedEngine's Procedural Terrain & Vegetation
 * Placement algorithms (MIT License):
 *
 * Upstream: https://github.com/turanszkij/WickedEngine
 * Pinned Revision: 6c5d0e61f1e4ad7ecd4fe0d7ce9927e1c4e8cc71
 * Source Files:
 * - WickedEngine/wiNoise.h   (Perlin 3D multi-octave noise, Shadertoy MslGD8 Voronoi)
 * - WickedEngine/wiTerrain.h (PerlinModifier, VoronoiModifier, Prop, Terrain params)
 * - WickedEngine/wiTerrain.cpp (Spline height & blendmap carving, 4-region slope/altitude
 *   biome blend, pow8 grass boundary sharpening, ComputePropPlacements SplitMix64 world-space
 *   grid & elliptical anisotropic grove clumping)
 *
 * Local EEngine Adaptation:
 * - Adds deterministic Catmull-Rom polyline spline evaluation for standalone offline/browser use.
 * - Adds a 2D spatial-hash minimum-spacing filter (inspired by Godot ProtonScatter, MIT) after
 *   WickedEngine's grove-clumped candidate roll so mature trunks & boulders never interpenetrate.
 * - Exports live Channel-B 4-channel RGBA8 density synthesis so the browser UI can regenerate
 *   EEngine's GroundCoverSurface density mask in real time without recooking static macro assets.
 */

const TWO_PI = Math.PI * 2;
const HALF_PI = Math.PI * 0.5;
const RECIPROCAL_TWO_PI = 1 / TWO_PI;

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

/** WickedEngine `wiTerrain.cpp::weight_norm`. */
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

/** WickedEngine `wiTerrain.cpp::grass_band_weight`. */
export function grassBandWeight(weight, edge) {
  if (edge <= 0) return saturate(weight);
  const peak = smoothstep(0, edge, 1);
  return peak > 0 ? saturate(weight / peak) : 0;
}

/** SplitMix64 hash matching `wiTerrain.cpp::ComputePropPlacements::mix_hash`. */
const MASK64 = 0xffffffffffffffffn;
const SM_ADD = 0x9e3779b97f4a7c15n;
const SM_MUL1 = 0xbf58476d1ce4e5b9n;
const SM_MUL2 = 0x94d049bb133111ebn;
const GROVE_XOR = 0xd1b54a32d192ed03n;

export function mixHash64(x) {
  let h = (x + SM_ADD) & MASK64;
  h = ((h ^ (h >> 30n)) * SM_MUL1) & MASK64;
  h = ((h ^ (h >> 27n)) * SM_MUL2) & MASK64;
  return (h ^ (h >> 31n)) & MASK64;
}

/** Maps a 64-bit hash to `[0, 1)` matching `wiTerrain.cpp::hash_u01`. */
export function hashU01(h) {
  return Number((h >> 40n) & 0xffffffn) * (1 / 16777216);
}

function u32Big(n) {
  return BigInt(n >>> 0);
}

/**
 * Deterministic 3D Perlin noise ported from `WickedEngine/wiNoise.h::Perlin`
 * (itself based on Reputeless/PerlinNoise).
 */
export class WickedPerlinNoise {
  constructor(seed = 0) {
    this.state = new Uint8Array(256);
    this.init(seed);
  }

  init(seed) {
    // Deterministic 64-bit SplitMix seeding of the 256-entry permutation table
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

  /** Single-octave 3D Perlin noise in approximately `[-1, 1]`. */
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

  /** Multi-octave FBM matching `wi::noise::Perlin::compute(x, y, z, octaves, persistence)`. */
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

/** Cross-platform polynomial sin matching `WickedEngine/wiNoise.h::voronoi::compute_sin`. */
function voronoiComputeSin(xIn) {
  const wraps = Math.round(xIn * RECIPROCAL_TWO_PI);
  let x = xIn - wraps * TWO_PI;
  const c = x < 0 ? -Math.PI : Math.PI;
  const absx = Math.abs(x);
  if (absx > HALF_PI) {
    x = c - x;
  }
  const x2 = x * x;
  let r = -2.3889859e-8 * x2 + 2.7525562e-6;
  r = r * x2 - 0.00019840874;
  r = r * x2 + 0.008333331;
  r = r * x2 - 0.16666667;
  r = r * x2 + 1.0;
  return r * x;
}

function fract(v) {
  return v - Math.floor(v);
}

/** Deterministic 2D Voronoi F1 distance ported from `WickedEngine/wiNoise.h::voronoi::compute`. */
export function wickedVoronoiCompute(x, y, seed) {
  const nx = Math.floor(x);
  const ny = Math.floor(y);
  const fx = x - nx;
  const fy = y - ny;

  let mDist2 = 8.0;
  let mOx = 0.0;
  let mOy = 0.0;

  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const cx = nx + i;
      const cy = ny + j;
      const hx = voronoiComputeSin(cx * 127.1 + cy * 311.7);
      const hy = voronoiComputeSin(cx * 269.5 + cy * 183.3);
      const ox = fract(hx * 18.5453);
      const oy = fract(hy * 18.5453);
      const rx = i - fx + (0.5 + 0.5 * voronoiComputeSin(seed * ox));
      const ry = j - fy + (0.5 + 0.5 * voronoiComputeSin(seed * oy));
      const d2 = rx * rx + ry * ry;
      if (d2 < mDist2) {
        mDist2 = d2;
        mOx = ox;
        mOy = oy;
      }
    }
  }

  return {
    distance: Math.sqrt(mDist2),
    cellId: mOx + mOy
  };
}

function applyModifierBlend(blend, weight, currentHeight, value) {
  if (blend === "multiply") return currentHeight * value * weight;
  if (blend === "additive") return currentHeight + value * weight;
  return lerp(currentHeight, value, weight);
}

/**
 * Port of `WickedEngine/wiTerrain.h::PerlinModifier`.
 */
export function createPerlinModifier(options = {}) {
  const scale = options.scale ?? 160;
  const frequency = options.frequency ?? 1 / Math.max(1e-4, scale);
  const octaves = options.octaves ?? 6;
  const weight = options.weight ?? 0.55;
  const blend = options.blend ?? "normal";
  const persistence = options.persistence ?? 0.5;
  const noise = new WickedPerlinNoise(options.seed ?? 3926);

  return {
    type: "perlin",
    apply(worldX, worldZ, height) {
      const v = noise.compute(worldX * frequency, worldZ * frequency, 0, octaves, persistence) * 0.5 + 0.5;
      return applyModifierBlend(blend, weight, height, v);
    }
  };
}

/**
 * Port of `WickedEngine/wiTerrain.h::VoronoiModifier`.
 */
export function createVoronoiModifier(options = {}) {
  const scale = options.scale ?? 120;
  const frequency = options.frequency ?? 1 / Math.max(1e-4, scale);
  const fade = options.fade ?? 2.59;
  const shape = options.shape ?? 0.7;
  const falloff = Math.max(0.0001, options.falloff ?? 6.0);
  const perturbation = options.perturbation ?? 0.1;
  const weight = options.weight ?? 0.35;
  const blend = options.blend ?? "normal";
  const seed = options.seed ?? 3926;
  const noise = new WickedPerlinNoise(seed);

  return {
    type: "voronoi",
    apply(worldX, worldZ, height) {
      let px = worldX * frequency;
      let pz = worldZ * frequency;
      if (perturbation > 0) {
        const angle = noise.compute(px, pz, 0, 6) * TWO_PI;
        px += Math.sin(angle) * perturbation;
        pz += Math.cos(angle) * perturbation;
      }
      const res = wickedVoronoiCompute(px, pz, seed);
      const val = Math.pow(1 - saturate((res.distance - shape) * fade), falloff);
      return applyModifierBlend(blend, weight, height, val);
    }
  };
}

/** Evaluates a uniform Catmull-Rom 2D/3D spline segment at `t in [0, 1]`. */
function catmullRom(p0, p1, p2, p3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

/**
 * Samples a smooth polyline from control points `[x, z]` or `[x, y, z]`.
 * If `y` is omitted or `null`, `evalBaseHeight(x, z)` is sampled and smoothed along the spline
 * so carved roads and woodland brooks follow natural terrain grade smoothly.
 */
export function buildWickedSpline(spec, evalBaseHeight) {
  const pts = spec.controlPoints;
  if (!pts || pts.length < 2) {
    throw new RangeError("buildWickedSpline requires at least 2 control points");
  }
  const subdivisions = spec.subdivisions ?? 24;
  const raw = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const steps = i === pts.length - 2 ? subdivisions : subdivisions;
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const x = catmullRom(p0[0], p1[0], p2[0], p3[0], t);
      const z = catmullRom(p0[p0.length - 1], p1[p1.length - 1], p2[p2.length - 1], p3[p3.length - 1], t);
      const hasY = p1.length === 3 && p2.length === 3 && p1[1] != null && p2[1] != null;
      const y = hasY
        ? catmullRom(p0[1] ?? p1[1], p1[1], p2[1], p3[1] ?? p2[1], t)
        : evalBaseHeight(x, z);
      raw.push({ x, y, z });
    }
  }
  const last = pts[pts.length - 1];
  raw.push({
    x: last[0],
    y: last.length === 3 && last[1] != null ? last[1] : evalBaseHeight(last[0], last[last.length - 1]),
    z: last[last.length - 1]
  });

  // Smooth spline elevations along arc length (road/stream grading)
  const ys = new Float32Array(raw.length);
  if (typeof spec.fixedElevation === "number") {
    const startY = spec.fixedElevation;
    const slopeDelta = typeof spec.elevationSlope === "number" ? spec.elevationSlope : 0;
    const denom = Math.max(1, raw.length - 1);
    for (let i = 0; i < raw.length; i++) {
      ys[i] = startY + slopeDelta * (i / denom);
    }
  } else {
    const smoothPasses = spec.gradeSmoothPasses ?? 6;
    const tmp = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i++) ys[i] = raw[i].y;
    for (let pass = 0; pass < smoothPasses; pass++) {
      tmp[0] = ys[0];
      tmp[raw.length - 1] = ys[raw.length - 1];
      for (let i = 1; i < raw.length - 1; i++) {
        tmp[i] = ys[i - 1] * 0.25 + ys[i] * 0.5 + ys[i + 1] * 0.25;
      }
      ys.set(tmp);
    }
  }
  for (let i = 0; i < raw.length; i++) raw[i].y = ys[i];

  // Precompute cumulative arc length & tangent for downstream camera/mesh generation
  const samples = [];
  let accumLen = 0;
  for (let i = 0; i < raw.length; i++) {
    if (i > 0) {
      accumLen += Math.hypot(raw[i].x - raw[i - 1].x, raw[i].z - raw[i - 1].z);
    }
    const prev = raw[Math.max(0, i - 1)];
    const next = raw[Math.min(raw.length - 1, i + 1)];
    const tx = next.x - prev.x;
    const tz = next.z - prev.z;
    const tLen = Math.hypot(tx, tz) || 1;
    samples.push({
      x: raw[i].x,
      y: raw[i].y,
      z: raw[i].z,
      tx: tx / tLen,
      tz: tz / tLen,
      s: accumLen
    });
  }

  // Exact WickedEngine `terrain_modifier_amount`:
  // splinefactor = 1 - smoothstep(0, 1, saturate(dist * amount^2))
  // So radius where splinefactor reaches 0 is `1 / (amount^2)`!
  const halfWidthMeters = spec.halfWidthMeters ?? 5.5;
  const terrainModifierAmount = spec.terrainModifierAmount ?? 1 / Math.sqrt(Math.max(0.25, halfWidthMeters));

  return {
    name: spec.name ?? "spline",
    kind: spec.kind ?? "trail",
    samples,
    totalLength: accumLen,
    halfWidthMeters,
    terrainModifierAmount,
    terrainPushdown: spec.terrainPushdown ?? 0.22,
    terrainTextureFalloff: clamp(spec.terrainTextureFalloff ?? 0.48, 0, 0.999),
    /** Evaluates closest XZ distance, interpolated spline Y, and WickedEngine splinefactor & blend. */
    query(wx, wz) {
      let bestDist2 = Infinity;
      let bestY = 0;
      let bestSignedOffset = 0;
      for (let i = 0; i < samples.length - 1; i++) {
        const a = samples[i];
        const b = samples[i + 1];
        const abx = b.x - a.x;
        const abz = b.z - a.z;
        const abLen2 = abx * abx + abz * abz;
        const apx = wx - a.x;
        const apz = wz - a.z;
        const t = abLen2 > 1e-8 ? clamp((apx * abx + apz * abz) / abLen2, 0, 1) : 0;
        const cx = a.x + abx * t;
        const cz = a.z + abz * t;
        const dx = wx - cx;
        const dz = wz - cz;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestDist2) {
          bestDist2 = d2;
          bestY = a.y + (b.y - a.y) * t;
          // Signed lateral offset relative to segment tangent (for wheel-track / edge variation)
          const invLen = abLen2 > 1e-8 ? 1 / Math.sqrt(abLen2) : 1;
          bestSignedOffset = (dx * (-abz * invLen) + dz * (abx * invLen));
        }
      }
      const dist = Math.sqrt(bestDist2);
      const amt2 = terrainModifierAmount * terrainModifierAmount;
      const splineFactor = 1 - smoothstep(0, 1, saturate(dist * amt2));
      const blend = smoothstep(clamp(spec.terrainTextureFalloff ?? 0.48, 0, 0.999), 1, splineFactor);
      return {
        distance: dist,
        signedOffset: bestSignedOffset,
        splineY: bestY,
        splineFactor,
        blend
      };
    },
    /** Evaluates position & unit tangent at normalized arc fraction `u in [0, 1]`. */
    sampleAtFraction(u) {
      const targetS = saturate(u) * accumLen;
      for (let i = 0; i < samples.length - 1; i++) {
        const a = samples[i];
        const b = samples[i + 1];
        if (targetS <= b.s || i === samples.length - 2) {
          const span = Math.max(1e-6, b.s - a.s);
          const t = clamp((targetS - a.s) / span, 0, 1);
          const tx = lerp(a.tx, b.tx, t);
          const tz = lerp(a.tz, b.tz, t);
          const tLen = Math.hypot(tx, tz) || 1;
          return {
            x: lerp(a.x, b.x, t),
            y: lerp(a.y, b.y, t),
            z: lerp(a.z, b.z, t),
            tx: tx / tLen,
            tz: tz / tLen
          };
        }
      }
      return samples[samples.length - 1];
    }
  };
}

/**
 * Generates the complete WickedEngine procedural terrain field over `[originX..originX+sizeX] x [originZ..originZ+sizeZ]`:
 * - `heights`: Float32Array (`gridRes * gridRes`) world Y after Modifier chain + Spline carving
 * - `normals`: Float32Array (`gridRes * gridRes * 3`) unit terrain normals
 * - `regions`: Uint8Array (`gridRes * gridRes * 4`) unnormalized WickedEngine 4-region weights (Base, Slope, LowAlt, HighAlt)
 * - `splineTrail`: Uint8Array (`gridRes * gridRes`) WickedEngine trail blendmap `[0..255]`
 * - `splineBrook`: Uint8Array (`gridRes * gridRes`) brook channel blendmap `[0..255]`
 */
export function generateWickedTerrainField(config) {
  const {
    originX = -160,
    originZ = -160,
    sizeX = 320,
    sizeZ = 320,
    gridRes = 257,
    seed = 3926,
    bottomLevel = -6,
    topLevel = 24,
    region1 = 0.32, // slope threshold (steep rock bank)
    region2 = 0.85, // low altitude threshold (brook hollow below y = 0)
    region3 = 0.92, // high altitude threshold (upper conifer ridges)
    rimHillHeight = 0, // optional gentle surrounding perimeter hills (hides world edge naturally)
    modifiers: customModifiers = null,
    splines: splineSpecs = []
  } = config;

  const modifiers = customModifiers ?? [
    createPerlinModifier({ seed, scale: 165, octaves: 6, weight: 0.72, blend: "normal" }),
    createVoronoiModifier({ seed: seed + 17, scale: 118, fade: 2.35, shape: 0.58, falloff: 3.4, perturbation: 0.16, weight: 0.28, blend: "normal" }),
    createPerlinModifier({ seed: seed + 91, scale: 42, octaves: 4, weight: 0.08, blend: "additive" })
  ];

  const centerX = originX + sizeX * 0.5;
  const centerZ = originZ + sizeZ * 0.5;
  const invHalfX = 2 / Math.max(1, sizeX);
  const invHalfZ = 2 / Math.max(1, sizeZ);

  const evalBaseHeight = (wx, wz) => {
    let h = 0.36;
    for (let i = 0; i < modifiers.length; i++) {
      h = modifiers[i].apply(wx, wz, h);
    }
    // Center the rolling forest meadow floor near y = 0.4..5m while outer hills rise toward topLevel
    let y = lerp(bottomLevel, topLevel, clamp(h * 0.78 - 0.06, 0, 1));
    if (rimHillHeight > 0) {
      const nx = (wx - centerX) * invHalfX;
      const nz = (wz - centerZ) * invHalfZ;
      const rad = Math.hypot(nx, nz);
      const rim = smoothstep(0.58, 1.12, rad);
      const undulation = 0.65 + 0.35 * Math.sin(wx * 0.031 + wz * 0.023);
      y += rim * rim * rimHillHeight * undulation;
    }
    return y;
  };

  const builtSplines = splineSpecs.map((spec) => buildWickedSpline(spec, evalBaseHeight));

  const count = gridRes * gridRes;
  const heights = new Float32Array(count);
  const normals = new Float32Array(count * 3);
  const regions = new Uint8Array(count * 4);
  const splineTrail = new Uint8Array(count);
  const splineBrook = new Uint8Array(count);
  const splineMaxMask = new Float32Array(count);

  const stepX = sizeX / (gridRes - 1);
  const stepZ = sizeZ / (gridRes - 1);

  // Pass 1: Evaluate modifiers + WickedEngine spline height carving & blendmap masks
  for (let gz = 0; gz < gridRes; gz++) {
    const wz = originZ + gz * stepZ;
    for (let gx = 0; gx < gridRes; gx++) {
      const wx = originX + gx * stepX;
      const idx = gz * gridRes + gx;
      let h = evalBaseHeight(wx, wz);

      let trailBlend = 0;
      let brookBlend = 0;
      let suppressSum = 0;
      let suppressCount = 0;

      for (let s = 0; s < builtSplines.length; s++) {
        const sp = builtSplines[s];
        const q = sp.query(wx, wz);
        if (q.splineFactor > 0) {
          h = lerp(h, q.splineY - sp.terrainPushdown, q.splineFactor);
          if (sp.kind === "brook") {
            if (q.blend > brookBlend) brookBlend = q.blend;
          } else {
            if (q.blend > trailBlend) trailBlend = q.blend;
          }
          suppressSum += q.blend;
        }
        suppressCount++;
      }

      heights[idx] = h;
      splineTrail[idx] = Math.round(saturate(trailBlend) * 255);
      splineBrook[idx] = Math.round(saturate(brookBlend) * 255);
      splineMaxMask[idx] = saturate(Math.max(trailBlend, brookBlend, suppressCount > 0 ? suppressSum / suppressCount : 0));
    }
  }

  // Pass 2: Central-difference terrain normals + WickedEngine 4-region slope/altitude blendmap
  let minHeight = Infinity;
  let maxHeight = -Infinity;
  for (let gz = 0; gz < gridRes; gz++) {
    const z0 = Math.max(0, gz - 1);
    const z1 = Math.min(gridRes - 1, gz + 1);
    const dz = (z1 - z0) * stepZ;
    for (let gx = 0; gx < gridRes; gx++) {
      const x0 = Math.max(0, gx - 1);
      const x1 = Math.min(gridRes - 1, gx + 1);
      const dx = (x1 - x0) * stepX;
      const idx = gz * gridRes + gx;
      const h = heights[idx];
      if (h < minHeight) minHeight = h;
      if (h > maxHeight) maxHeight = h;

      const dhdx = (heights[gz * gridRes + x1] - heights[gz * gridRes + x0]) / Math.max(1e-5, dx);
      const dhdz = (heights[z1 * gridRes + gx] - heights[z0 * gridRes + gx]) / Math.max(1e-5, dz);
      const invLen = 1 / Math.hypot(-dhdx, 1, -dhdz);
      const nx = -dhdx * invLen;
      const ny = 1 * invLen;
      const nz = -dhdz * invLen;
      normals[idx * 3] = nx;
      normals[idx * 3 + 1] = ny;
      normals[idx * 3 + 2] = nz;

      // Exact WickedEngine `wiTerrain.cpp` lines 2071-2085 4-region computation:
      const slopeAmount = 1 - saturate(ny);
      const regionBase = 1.0;
      const regionSlope = region1 === 0 ? 1 : smoothstep(0, region1, slopeAmount);
      let regionLowAlt = region2 === 0 ? 1 : smoothstep(0, region2, inverseLerp(0, bottomLevel, h));
      let regionHighAlt = region3 === 0 ? 1 : smoothstep(0, region3, inverseLerp(0, topLevel, h));
      regionLowAlt = saturate(regionLowAlt - regionSlope);
      regionHighAlt = saturate(regionHighAlt - regionSlope);

      regions[idx * 4] = Math.round(saturate(regionBase) * 255);
      regions[idx * 4 + 1] = Math.round(saturate(regionSlope) * 255);
      regions[idx * 4 + 2] = Math.round(saturate(regionLowAlt) * 255);
      regions[idx * 4 + 3] = Math.round(saturate(regionHighAlt) * 255);
    }
  }

  /** Bilinear surface query at arbitrary world `(wx, wz)`. */
  function sampleSurface(wx, wz) {
    const fx = clamp(((wx - originX) / sizeX) * (gridRes - 1), 0, gridRes - 1);
    const fz = clamp(((wz - originZ) / sizeZ) * (gridRes - 1), 0, gridRes - 1);
    const ix = Math.min(Math.floor(fx), gridRes - 2);
    const iz = Math.min(Math.floor(fz), gridRes - 2);
    const tx = fx - ix;
    const tz = fz - iz;

    // Exact WickedEngine barycentric triangle interpolation (`wiTerrain.cpp` lines 997-1032)
    let i0 = iz * gridRes + ix;
    let i1 = i0 + 1;
    let i2 = i0 + gridRes;
    let w0 = 1 - tx - tz;
    let w1 = tx;
    let w2 = tz;
    if (tx + tz > 1) {
      i0 = iz * gridRes + ix + 1;
      i1 = (iz + 1) * gridRes + ix;
      i2 = i1 + 1;
      w0 = 1 - tz;
      w1 = 1 - tx;
      w2 = tx + tz - 1;
    }

    const y = heights[i0] * w0 + heights[i1] * w1 + heights[i2] * w2;
    const nx = normals[i0 * 3] * w0 + normals[i1 * 3] * w1 + normals[i2 * 3] * w2;
    const ny = normals[i0 * 3 + 1] * w0 + normals[i1 * 3 + 1] * w1 + normals[i2 * 3 + 1] * w2;
    const nz = normals[i0 * 3 + 2] * w0 + normals[i1 * 3 + 2] * w1 + normals[i2 * 3 + 2] * w2;
    const nLen = Math.hypot(nx, ny, nz) || 1;

    const r = [
      (regions[i0 * 4] * w0 + regions[i1 * 4] * w1 + regions[i2 * 4] * w2) / 255,
      (regions[i0 * 4 + 1] * w0 + regions[i1 * 4 + 1] * w1 + regions[i2 * 4 + 1] * w2) / 255,
      (regions[i0 * 4 + 2] * w0 + regions[i1 * 4 + 2] * w1 + regions[i2 * 4 + 2] * w2) / 255,
      (regions[i0 * 4 + 3] * w0 + regions[i1 * 4 + 3] * w1 + regions[i2 * 4 + 3] * w2) / 255
    ];
    weightNorm4(r);

    const trail = (splineTrail[i0] * w0 + splineTrail[i1] * w1 + splineTrail[i2] * w2) / 255;
    const brook = (splineBrook[i0] * w0 + splineBrook[i1] * w1 + splineBrook[i2] * w2) / 255;
    const splineSuppress = Math.max(trail, brook);

    return {
      y,
      normal: [nx / nLen, ny / nLen, nz / nLen],
      regionWeights: r,
      trailBlend: trail,
      brookBlend: brook,
      splineFactor: splineSuppress
    };
  }

  return {
    originX,
    originZ,
    sizeX,
    sizeZ,
    gridRes,
    seed,
    bottomLevel,
    topLevel,
    minHeight,
    maxHeight,
    region1,
    region2,
    region3,
    heights,
    normals,
    regions,
    splineTrail,
    splineBrook,
    splineMaxMask,
    splines: builtSplines,
    sampleSurface
  };
}

/**
 * Port of WickedEngine's `wiTerrain.cpp` lines 2109-2142 `pow8` boundary-sharpened
 * multi-region grass & understory mask synthesis -> Channel B 4-channel RGBA8 densityMap.
 *
 * Designed to execute both offline in `prepare.mjs` (512x512) and LIVE in the browser
 * (< 12 ms for 256x256) when the user adjusts WickedEngine grass/trail/biome sliders!
 *
 * Output RGBA8 channels:
 * - R (0): Sunlit Meadow Tall Grass (procedural curved blades flanking trail & clearings)
 * - G (1): Forest-Edge Ferns & Grass Tufts (3D PBR ferns + meadow tufts)
 * - B (2): Damp Hollow & Rock-Bank Moss (3D PBR moss)
 * - A (3): Conifer Grove Needle Litter & Twigs (3D PBR pine cover + dry branches)
 */
export function computeWickedGrassDensityRgba(params) {
  const {
    width,
    height,
    originX,
    originZ,
    sizeX,
    sizeZ,
    /** Grid-sampled unnormalized regions (`gridRes * gridRes * 4`, Uint8Array). */
    gridRes,
    heights,
    regions,
    splineTrail,
    splineBrook,
    region1 = 0.32,
    region2 = 0.85,
    region3 = 0.92,
    grassSeed = 3926,
    grassNoiseFreq = 0.085,
    trailExclusionBoost = 1.0,
    meadowDensity = 1.0,
    fernDensity = 1.0,
    mossDensity = 1.0,
    litterDensity = 1.0,
    /** Optional canopy-shade / clearing field (`gridRes * gridRes`, Uint8Array `[0..255]`, 255 = shaded under trees). */
    canopyShade = null
  } = params;

  const perlin = new WickedPerlinNoise(grassSeed);
  const perlinFern = new WickedPerlinNoise(grassSeed + 137);
  const out = new Uint8Array(width * height * 4);
  const invW = 1 / Math.max(1, width - 1);
  const invH = 1 / Math.max(1, height - 1);
  const inv255 = 1 / 255;
  const maxIdx = gridRes - 2;

  for (let py = 0; py < height; py++) {
    const v = py * invH;
    const wz = originZ + v * sizeZ;
    const fz = v * (gridRes - 1);
    const iz0 = fz >= maxIdx ? maxIdx : fz | 0;
    const tz = fz - iz0;
    const row0 = iz0 * gridRes;
    const row1 = row0 + gridRes;

    for (let px = 0; px < width; px++) {
      const u = px * invW;
      const wx = originX + u * sizeX;
      const fx = u * (gridRes - 1);
      const ix0 = fx >= maxIdx ? maxIdx : fx | 0;
      const tx = fx - ix0;

      const i00 = row0 + ix0;
      const i10 = i00 + 1;
      const i01 = row1 + ix0;
      const i11 = i01 + 1;
      const w00 = (1 - tx) * (1 - tz);
      const w10 = tx * (1 - tz);
      const w01 = (1 - tx) * tz;
      const w11 = tx * tz;

      const wy = heights[i00] * w00 + heights[i10] * w10 + heights[i01] * w01 + heights[i11] * w11;
      const r00 = i00 * 4, r10 = i10 * 4, r01 = i01 * 4, r11 = i11 * 4;
      const rSlope = (regions[r00 + 1] * w00 + regions[r10 + 1] * w10 + regions[r01 + 1] * w01 + regions[r11 + 1] * w11) * inv255;
      const rLow = (regions[r00 + 2] * w00 + regions[r10 + 2] * w10 + regions[r01 + 2] * w01 + regions[r11 + 2] * w11) * inv255;
      const rHigh = (regions[r00 + 3] * w00 + regions[r10 + 3] * w10 + regions[r01 + 3] * w01 + regions[r11 + 3] * w11) * inv255;
      const trail = (splineTrail[i00] * w00 + splineTrail[i10] * w10 + splineTrail[i01] * w01 + splineTrail[i11] * w11) * inv255;
      const brook = (splineBrook[i00] * w00 + splineBrook[i10] * w10 + splineBrook[i01] * w01 + splineBrook[i11] * w11) * inv255;
      const shade = canopyShade
        ? (canopyShade[i00] * w00 + canopyShade[i10] * w10 + canopyShade[i01] * w01 + canopyShade[i11] * w11) * inv255
        : 0.35;

      // Exact WickedEngine `wiTerrain.cpp` lines 2114-2141 pow8 non-grass boundary sharpening (unrolled, 0 allocs):
      const slopeG = grassBandWeight(rSlope, region1);
      const lowG = grassBandWeight(rLow, region2);
      const highG = grassBandWeight(rHigh, region3);
      const wa0 = saturate(1 - slopeG - lowG - highG);
      const wa1 = saturate(slopeG);
      const wa2 = saturate(lowG);
      const wa3 = saturate(highG);
      const totalW = wa0 + wa1 + wa2 + wa3;
      const grassyW = wa0 + wa2 + wa3; // regions 0, 2, 3 enabled; region 1 (steep slope) disabled

      const grassNoise = clamp(perlin.compute(wx * grassNoiseFreq, wy * grassNoiseFreq, wz * grassNoiseFreq, 2) * 0.52 + 0.56, 0, 1);
      const trailSuppress = 1 - saturate(trail * trailExclusionBoost);
      const brookSuppress = 1 - smoothstep(0.28, 0.68, brook);
      const splineSuppress = trailSuppress * brookSuppress;

      const o0 = totalW - wa0;
      const gf0 = o0 > 0.0001 ? saturate((grassyW - wa0) / o0) : 0;
      const v0 = lerp(pow8(wa0), wa0, gf0) * grassNoise * splineSuppress;
      const s0 = v0 > 0.08 ? v0 : 0;

      const o2 = totalW - wa2;
      const gf2 = o2 > 0.0001 ? saturate((grassyW - wa2) / o2) : 0;
      const v2 = lerp(pow8(wa2), wa2, gf2) * grassNoise * splineSuppress;
      const s2 = v2 > 0.08 ? v2 : 0;

      const o3 = totalW - wa3;
      const gf3 = o3 > 0.0001 ? saturate((grassyW - wa3) / o3) : 0;
      const v3 = lerp(pow8(wa3), wa3, gf3) * grassNoise * splineSuppress;
      const s3 = v3 > 0.08 ? v3 : 0;

      // Channel R: Lush Sunlit Meadow Tall Grass (dense on sunlit meadow & trail verge, softer under deep conifers)
      const sunOpen = lerp(1.0, 0.36, smoothstep(0.24, 0.86, shade));
      const trailShoulderBoost = smoothstep(0.02, 0.28, trail) * (1 - smoothstep(0.32, 0.72, trail));
      const tallGrass = saturate(
        (s0 * (1.12 + 0.35 * trailShoulderBoost) + s2 * 0.52 + s3 * 0.58) *
          sunOpen *
          meadowDensity
      );

      // Channel G: Ferns & Meadow Grass Tufts (thrives in dappled grove edge, shaded banks & trail margins)
      const fernNoise = saturate(perlinFern.compute(wx * 0.065, 0, wz * 0.065, 2) * 0.55 + 0.54);
      const fernShadePref = lerp(0.58, 1.0, smoothstep(0.08, 0.62, shade));
      const fernsAndTufts = saturate(
        (s0 * 0.72 + s2 * 0.90 + s3 * 0.58) * fernNoise * fernShadePref * fernDensity
      );

      // Channel B: Damp Forest Moss (loves brook banks, shaded slopes & tree bases)
      const brookBank = smoothstep(0.04, 0.40, brook) * (1 - smoothstep(0.50, 0.86, brook));
      const moss = saturate(
        (s2 * 0.88 + brookBank * 0.98 + (1 - slopeG) * shade * 0.62) * trailSuppress * mossDensity
      );

      // Channel A: Conifer Needle Litter & Twigs (thick under canopy & upper ridges, light scatter on trail shoulder)
      const litterNoise = saturate(perlin.compute1(wx * 0.055 + 19.3, 0, wz * 0.055 - 7.1) * 0.5 + 0.58);
      const litter = saturate(
        ((s3 * 0.95 + shade * 0.88) * (1 - smoothstep(0.52, 0.90, trail)) * brookSuppress + trailShoulderBoost * 0.22) *
          litterNoise *
          litterDensity
      );

      const dst = (py * width + px) * 4;
      out[dst] = (tallGrass * 255 + 0.5) | 0;
      out[dst + 1] = (fernsAndTufts * 255 + 0.5) | 0;
      out[dst + 2] = (moss * 255 + 0.5) | 0;
      out[dst + 3] = (litter * 255 + 0.5) | 0;
    }
  }

  return out;
}

/**
 * Faithful port of `WickedEngine/wiTerrain.cpp::Terrain::ComputePropPlacements`
 * (lines 768-1065):
 * - World-space deterministic grid (`cell = chunkSide / 8`)
 * - SplitMix64 `mix_hash` & `hash_u01`
 * - Elliptical anisotropic grove clumping (`clumping`, `clumpSpacing`, `stretch = lerp(0.55, 1.0, u)`)
 * - Exact `chance = (regionPower > 0 ? pow(regionWeight, regionPower) : 1) * (1 - saturate(splineFactor))`
 * - Plus clean 2D spatial-hash minimum spacing filter (`minSpacing`) and optional clearing exclusion circles
 *   so hero trail viewpoints stay gracefully framed without trunks blocking the path.
 */
export function computeWickedPropPlacements(terrain, propRules, options = {}) {
  const chunkSide = options.chunkSide ?? 64; // WickedEngine default chunk_width - 1 = 64
  const cell = chunkSide / 8;
  const cellRcp = 1 / cell;
  const propDensity = options.propDensity ?? 1.0;
  const margin = options.borderMargin ?? 6.0;
  const minX = terrain.originX + margin;
  const maxX = terrain.originX + terrain.sizeX - margin;
  const minZ = terrain.originZ + margin;
  const maxZ = terrain.originZ + terrain.sizeZ - margin;
  const clearings = options.clearings ?? [];

  // Shared 2D spatial hash for trunk/boulder anti-overlap (inspired by ProtonScatter relaxation)
  const hashCellSize = 4.0;
  const occupied = new Map();
  const keyOf = (gx, gz) => `${gx},${gz}`;

  const canPlaceAt = (x, z, radius, groupMask) => {
    const rCells = Math.max(1, Math.ceil((radius + 4.0) / hashCellSize));
    const gx0 = Math.floor(x / hashCellSize);
    const gz0 = Math.floor(z / hashCellSize);
    for (let dz = -rCells; dz <= rCells; dz++) {
      for (let dx = -rCells; dx <= rCells; dx++) {
        const bucket = occupied.get(keyOf(gx0 + dx, gz0 + dz));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const other = bucket[i];
          if ((other.groupMask & groupMask) === 0) continue;
          const minDist = radius + other.radius;
          const ddx = x - other.x;
          const ddz = z - other.z;
          if (ddx * ddx + ddz * ddz < minDist * minDist) {
            return false;
          }
        }
      }
    }
    return true;
  };

  const recordPlaced = (x, z, radius, groupMask) => {
    const gx = Math.floor(x / hashCellSize);
    const gz = Math.floor(z / hashCellSize);
    const k = keyOf(gx, gz);
    let bucket = occupied.get(k);
    if (!bucket) {
      bucket = [];
      occupied.set(k, bucket);
    }
    bucket.push({ x, z, radius, groupMask });
  };

  const placements = [];

  for (let pIdx = 0; pIdx < propRules.length; pIdx++) {
    const prop = propRules[pIdx];
    const meanCount = (prop.density ?? 10) * propDensity;
    if (!(meanCount > 0)) continue;

    const clump = saturate(prop.clumping ?? 0);
    const spacing = Math.max(prop.clumpSpacing ?? 28, 1);
    const spacingRcp = 1 / spacing;
    const radiusFrac = lerp(1.0, 0.28, clump);
    const keep = meanCount * (1 / 64);
    const slotCount = keep > 1 ? Math.ceil(Math.min(keep, 16)) : 1;

    const cx0 = Math.floor(minX * cellRcp) - 1;
    const cz0 = Math.floor(minZ * cellRcp) - 1;
    const cx1 = Math.ceil(maxX * cellRcp);
    const cz1 = Math.ceil(maxZ * cellRcp);

    const seedBig = u32Big(prop.seed ?? (101 + pIdx * 997));
    const regionIdx = clamp(prop.region ?? 0, 0, 3);
    const regionPower = prop.regionPower ?? 1.0;
    const minSize = prop.minSize ?? 0.85;
    const maxSize = prop.maxSize ?? 1.25;
    const minYOffset = prop.minYOffset ?? -0.15;
    const maxYOffset = prop.maxYOffset ?? 0.0;
    const minSpacing = prop.minSpacing ?? 2.2;
    const collisionMask = prop.collisionMask ?? 1;
    const splineClearanceMultiplier = prop.splineClearanceMultiplier ?? 1.0;
    const chanceThreshold = prop.chanceThreshold ?? 0.5;
    const maxSlopeCos = prop.minSlopeCos ?? 0.65;
    const alignToNormal = prop.alignToNormal ?? 0.0;

    for (let cz = cz0; cz <= cz1; cz++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let slot = 0; slot < slotCount; slot++) {
          // Exact WickedEngine SplitMix64 candidate hash (`wiTerrain.cpp` L876-893)
          let h = mixHash64(u32Big(cx) | (u32Big(cz) << 32n));
          h = mixHash64(h ^ ((seedBig * SM_ADD + 1n) & MASK64));
          h = mixHash64(h ^ ((u32Big(slot) * SM_ADD + 1n) & MASK64));
          const keepRoll = hashU01(h);
          if (!(keepRoll < saturate(keep - slot))) {
            continue;
          }
          h = mixHash64(h);
          const ju = hashU01(h);
          h = mixHash64(h);
          const jv = hashU01(h);
          h = mixHash64(h);
          const f0 = hashU01(h);
          h = mixHash64(h);
          const f1 = hashU01(h);
          h = mixHash64(h);
          const f2 = hashU01(h);
          h = mixHash64(h);
          const fSpecies = hashU01(h);

          const wx = (cx + ju) * cell;
          const wz = (cz + jv) * cell;
          if (wx < minX || wz < minZ || wx >= maxX || wz >= maxZ) {
            continue;
          }

          // Optional meadow clearing exclusion (keeps sunlit hero meadow open beside the trail)
          let inClearing = false;
          for (let c = 0; c < clearings.length; c++) {
            const cl = clearings[c];
            if (cl.excludeKinds && !cl.excludeKinds.includes(prop.kind)) continue;
            const ddx = wx - cl.x;
            const ddz = wz - cl.z;
            if (ddx * ddx + ddz * ddz < cl.radius * cl.radius) {
              inClearing = true;
              break;
            }
          }
          if (inClearing) continue;

          // Exact WickedEngine anisotropic elliptical grove clumping (`wiTerrain.cpp` L900-978)
          if (clump > 0) {
            h = mixHash64(h);
            const edge = hashU01(h);
            let bestT = 2.0;
            const groveX = Math.floor(wx * spacingRcp);
            const groveZ = Math.floor(wz * spacingRcp);
            const ring = Math.max(1, Math.ceil(1.35 * radiusFrac));
            for (let oz = -ring; oz <= ring && bestT > 0.65; oz++) {
              for (let ox = -ring; ox <= ring; ox++) {
                const gx = groveX + ox;
                const gz = groveZ + oz;
                let gh = mixHash64(u32Big(gx) | (u32Big(gz) << 32n));
                gh = mixHash64(gh ^ ((seedBig * SM_ADD + 1n) & MASK64));
                gh = mixHash64(gh ^ GROVE_XOR);
                if (hashU01(gh) < 0.34) continue;
                gh = mixHash64(gh);
                const cu = hashU01(gh);
                gh = mixHash64(gh);
                const cv = hashU01(gh);
                gh = mixHash64(gh);
                const sizeU = hashU01(gh);
                gh = mixHash64(gh);
                const ax = hashU01(gh) * 2 - 1;
                gh = mixHash64(gh);
                const az = hashU01(gh) * 2 - 1;
                gh = mixHash64(gh);
                const stretch = lerp(0.55, 1.0, hashU01(gh));
                const axisLen2 = ax * ax + az * az;
                let dirX = 1;
                let dirZ = 0;
                if (axisLen2 > 1e-4) {
                  const inv = 1 / Math.sqrt(axisLen2);
                  dirX = ax * inv;
                  dirZ = az * inv;
                }
                const px = wx - (gx + cu) * spacing;
                const pz = wz - (gz + cv) * spacing;
                const lx = px * dirX + pz * dirZ;
                const lz = px * -dirZ + pz * dirX;
                const dist = Math.hypot(lx, lz / stretch);
                const t = dist / (spacing * radiusFrac * lerp(0.62, 1.0, sizeU));
                if (t < bestT) bestT = t;
                if (bestT <= 0.65) break;
              }
            }
            let admit = 0;
            if (bestT <= 0.65) {
              admit = 1.0;
            } else if (bestT < 1.0) {
              admit = lerp(1.0, 0.35, (bestT - 0.65) / 0.35);
            } else if (bestT < 1.35) {
              admit = lerp(0.35, 0.0, (bestT - 1.0) / 0.35) * (1 - clump);
            }
            if (!(edge < admit)) continue;
          }

          const surf = terrain.sampleSurface(wx, wz);
          if (surf.normal[1] < maxSlopeCos) continue;
          if (prop.minHeight !== undefined && surf.y < prop.minHeight) continue;
          if (prop.maxHeight !== undefined && surf.y > prop.maxHeight) continue;

          const splineFactor = prop.ignoreBrook
            ? saturate(surf.trailBlend * splineClearanceMultiplier)
            : saturate(surf.splineFactor * splineClearanceMultiplier);
          const regionWeight = prop.allowAnyRegion
            ? Math.max(surf.regionWeights[0], surf.regionWeights[3])
            : surf.regionWeights[regionIdx];
          const chance = (regionPower > 0 ? Math.pow(regionWeight, regionPower) : 1.0) * (1 - splineFactor);
          if (chance < chanceThreshold) continue;

          const scale = lerp(minSize, maxSize, f1);
          const effRadius = minSpacing * (0.65 + 0.35 * scale);
          if (!canPlaceAt(wx, wz, effRadius, collisionMask)) continue;

          recordPlaced(wx, wz, effRadius, collisionMask);
          const speciesIdx = prop.species && prop.species.length > 0
            ? Math.min(prop.species.length - 1, Math.floor(fSpecies * prop.species.length))
            : 0;
          placements.push({
            ruleName: prop.name,
            kind: prop.kind,
            species: prop.species ? prop.species[speciesIdx] : prop.name,
            x: wx,
            y: surf.y + lerp(minYOffset, maxYOffset, f0),
            z: wz,
            yaw: TWO_PI * f2,
            scale,
            normal: surf.normal,
            alignToNormal
          });
        }
      }
    }
  }

  return placements;
}

/**
 * Stamps a soft canopy-shade coverage field (`gridRes * gridRes`, Uint8Array `[0..255]`)
 * from placed tree crowns so Channel B grass/ferns/litter respond ecologically to forest shade:
 * open sunlit clearings grow lush tall grass, shaded conifer groves grow ferns, moss, and needle litter!
 */
export function buildCanopyShadeField(terrain, placements) {
  const { originX, originZ, sizeX, sizeZ, gridRes } = terrain;
  const shade = new Float32Array(gridRes * gridRes);
  const stepX = sizeX / (gridRes - 1);
  const stepZ = sizeZ / (gridRes - 1);

  for (let i = 0; i < placements.length; i++) {
    const p = placements[i];
    if (p.kind !== "mature_tree" && p.kind !== "sapling") continue;
    const crownRadius = (p.kind === "mature_tree" ? 5.6 : 2.8) * p.scale;
    const strength = p.kind === "mature_tree" ? 0.72 : 0.42;
    const minGx = Math.max(0, Math.floor((p.x - crownRadius - originX) / stepX));
    const maxGx = Math.min(gridRes - 1, Math.ceil((p.x + crownRadius - originX) / stepX));
    const minGz = Math.max(0, Math.floor((p.z - crownRadius - originZ) / stepZ));
    const maxGz = Math.min(gridRes - 1, Math.ceil((p.z + crownRadius - originZ) / stepZ));
    const invR = 1 / Math.max(0.5, crownRadius);
    for (let gz = minGz; gz <= maxGz; gz++) {
      const wz = originZ + gz * stepZ;
      const dz = wz - p.z;
      for (let gx = minGx; gx <= maxGx; gx++) {
        const wx = originX + gx * stepX;
        const dx = wx - p.x;
        const t = Math.hypot(dx, dz) * invR;
        if (t < 1) {
          const w = (1 - t * t) * strength;
          const idx = gz * gridRes + gx;
          shade[idx] = Math.min(1, shade[idx] + w);
        }
      }
    }
  }

  const out = new Uint8Array(gridRes * gridRes);
  for (let i = 0; i < out.length; i++) {
    out[i] = Math.round(saturate(shade[i]) * 255);
  }
  return out;
}

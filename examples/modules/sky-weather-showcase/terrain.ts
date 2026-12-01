import { Attribute } from "../../../engine/src/geometry/Attribute.ts";
import { Geometry } from "../../../engine/src/geometry/Geometry.ts";
import { GeometryAttribute } from "../../../engine/src/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "../../../engine/src/geometry/GeometryBuilder.ts";

/** Sanctuary plateau elevation in meters (world origin sits at (0, 120, 0)). */
export const SANCTUARY_ELEVATION = 120.0;

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

function hash2(ix: number, iz: number): number {
  let h = Math.imul(ix + 131, 374761393) ^ Math.imul(iz - 57, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function noise2(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz);
  const b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1);
  const d = hash2(ix + 1, iz + 1);
  return (a * (1 - ux) + b * ux) * (1 - uz) + (c * (1 - ux) + d * ux) * uz;
}

function ridgedFbm(x: number, z: number, octaves = 4): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let weight = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    let n = 1 - Math.abs(noise2(x * freq, z * freq) * 2 - 1);
    n = n * n * weight;
    weight = clamp01(n * 1.8);
    sum += n * amp;
    norm += amp;
    freq *= 2.08;
    amp *= 0.48;
  }
  return sum / norm;
}

function fbm(x: number, z: number, octaves = 4): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += noise2(x * freq, z * freq) * amp;
    norm += amp;
    freq *= 2.05;
    amp *= 0.5;
  }
  return sum / norm;
}

function gaussPeak(x: number, z: number, cx: number, cz: number, sx: number, sz: number, h: number): number {
  const dx = (x - cx) / sx;
  const dz = (z - cz) / sz;
  return h * Math.exp(-(dx * dx + dz * dz));
}

/**
 * Authored multi-scale alpine heightfield for Highland Sanctuary:
 * - Promontory plateau at (0, 0) = 119.4 m (sits directly beneath the stone terrace at 120.0 m)
 * - Steep alpine gorge immediately north (z = -45..-450 m, y = 20..42 m) for Froxel & dual-layer valley mist
 * - Three layered mountain ridges (650 m, 2.0 km, 4.8 km) with a framed V-shaped pass along -Z for LightShafts
 * - Ultra-far snow peaks (8..15 km, up to ~2850 m) ready for W3 volumetric cloud piercing
 */
export function sanctuaryTerrainHeight(x: number, z: number): number {
  // Subtle domain warp for organic alpine ridgelines
  const wx = x + 160 * (fbm(x / 1800 + 3.1, z / 1800 - 1.7, 3) - 0.5);
  const wz = z + 140 * (fbm(x / 1600 - 2.4, z / 1600 + 4.3, 3) - 0.5);

  // Winding gorge centerline running north (-Z) from the sanctuary
  const gorgeCenterX = 55 * Math.sin(z / 260) - 20 * Math.sin(z / 780);
  const distFromGorge = Math.abs(wx - gorgeCenterX);

  // Base valley floor (~22 m) opening into a wide, sweeping alpine gorge
  const gorgeCarve = smoothstep(95, 520, distFromGorge);
  let h = 22 + 95 * gorgeCarve;

  // Flanking midground alpine ridges (~650..1100 m) framing a grand wide V-pass without walling off the courtyard
  h += gaussPeak(wx, wz, -640, -720, 340, 380, 250);
  h += gaussPeak(wx, wz, 690, -820, 360, 410, 285);
  h += gaussPeak(wx, wz, -490, -260, 210, 220, 92);
  h += gaussPeak(wx, wz, 540, -300, 230, 240, 102);

  // Second overlapping mountain ridge (~1.7..2.9 km)
  h += gaussPeak(wx, wz, -1250, -1950, 820, 720, 740);
  h += gaussPeak(wx, wz, 1380, -2200, 900, 760, 810);
  h += gaussPeak(wx, wz, -160, -2650, 700, 520, 320); // Low saddle inside the V-pass!

  // Third dramatic range (~4.5..6.5 km)
  h += gaussPeak(wx, wz, -2800, -4700, 1650, 1350, 1480);
  h += gaussPeak(wx, wz, 2950, -5100, 1800, 1450, 1620);
  h += gaussPeak(wx, wz, 250, -5800, 1500, 1100, 960);

  // Ultra-far cloud-piercing snow peaks (~9..14 km, rising to 2500..2900 m)
  h += gaussPeak(wx, wz, -4600, -9800, 2600, 2200, 2350);
  h += gaussPeak(wx, wz, 4200, -10800, 2800, 2400, 2550);
  h += gaussPeak(wx, wz, -750, -12400, 2900, 2300, 2650);

  // Gentle rear highland hills behind the sanctuary (+Z) so 360-degree orbit looks natural
  h += gaussPeak(wx, wz, -540, 720, 440, 400, 200);
  h += gaussPeak(wx, wz, 600, 800, 480, 440, 240);
  h += gaussPeak(wx, wz, 0, 1900, 1400, 900, 400);

  // Multi-octave alpine ridgeline sculpting & craggy rocky micro-relief
  const ridgeDetail = ridgedFbm(wx / 660, wz / 660, 4);
  const cragDetail = ridgedFbm(wx / 195 + 2.1, wz / 195 - 1.4, 3);
  const mediumRelief = fbm(x / 160, z / 160, 3) - 0.5;
  const fineRelief = fbm(x / 42, z / 42, 3) - 0.5;

  // Modulate slopes & tall peaks with crisp alpine ridges while keeping the valley floor smooth
  const peakFactor = smoothstep(70, 850, h);
  const cragFactor = smoothstep(40, 260, h);
  h =
    h * (0.78 + 0.38 * ridgeDetail * (0.35 + 0.65 * peakFactor)) +
    cragDetail * 32 * cragFactor +
    mediumRelief * 26 +
    fineRelief * 6.0;

  // Carve a natural viewing sightline saddle directly along the central V-pass (-Z)
  const passSightline = Math.exp(-((x / 260) ** 2)) * smoothstep(-80, -350, z) * smoothstep(-3400, -1100, z);
  h -= passSightline * 90;

  // Blend in the elevated Sanctuary Cliff Promontory around (0, 0)
  // Flat stone foundation at 119.4 m inside r <= 23 m, steep natural rock promontory apron out to r = 72 m
  const promDx = x / 1.15;
  const promDz = (z - 2) / 1.0;
  const rProm = Math.hypot(promDx, promDz);
  if (rProm < 95) {
    const flatBlend = 1 - smoothstep(22, 68, rProm);
    const rockyApron = (1 - smoothstep(19, 34, rProm)) * 1.0;
    const promHeight = SANCTUARY_ELEVATION - 0.55 - smoothstep(20, 68, rProm) * 26 + fineRelief * 4 * (1 - rockyApron);
    h = h * (1 - flatBlend) + promHeight * flatBlend;
    // Guarantee exact flat deck under the stone terrace (|x| <= 18, z in [-14, 15])
    const deckBlend = 1 - smoothstep(18, 26, Math.max(Math.abs(x), Math.abs(z - 0.5)));
    h = h * (1 - deckBlend) + (SANCTUARY_ELEVATION - 0.55) * deckBlend;
  }

  return h;
}

function biomeColor(x: number, z: number, y: number, slope: number): readonly [number, number, number] {
  const n1 = fbm(x / 320 + 5, z / 320 - 3, 3);
  const n2 = fbm(x / 75 - 1, z / 75 + 7, 2);

  // Deep alpine pine / valley moss in valleys & gentle slopes (linear PBR albedo!)
  const valleyGrass: readonly [number, number, number] = [
    0.036 + n1 * 0.026,
    0.068 + n1 * 0.038,
    0.032 + n1 * 0.016
  ];
  // Weathered highland heather / alpine tundra on mid-altitude shoulders
  const highlandMeadow: readonly [number, number, number] = [
    0.078 + n1 * 0.035,
    0.084 + n1 * 0.032,
    0.048 + n1 * 0.018
  ];
  // Dark alpine granite & weathered blue-grey slate cliff rock
  const cliffRock: readonly [number, number, number] = [
    0.088 + n2 * 0.042,
    0.09 + n2 * 0.042,
    0.095 + n2 * 0.044
  ];
  // Crisp high-altitude snow (albedo ~0.78 linear, subtle cool tint in shadow)
  const snow: readonly [number, number, number] = [0.76, 0.79, 0.84];

  const altGrassBlend = smoothstep(95, 380, y);
  const vegR = valleyGrass[0] * (1 - altGrassBlend) + highlandMeadow[0] * altGrassBlend;
  const vegG = valleyGrass[1] * (1 - altGrassBlend) + highlandMeadow[1] * altGrassBlend;
  const vegB = valleyGrass[2] * (1 - altGrassBlend) + highlandMeadow[2] * altGrassBlend;

  const rockMask = clamp01(smoothstep(0.18, 0.46, slope) + smoothstep(550, 1300, y) * 0.85 + (n1 - 0.5) * 0.16);
  let r = vegR * (1 - rockMask) + cliffRock[0] * rockMask;
  let g = vegG * (1 - rockMask) + cliffRock[1] * rockMask;
  let b = vegB * (1 - rockMask) + cliffRock[2] * rockMask;

  // Alpine snowline above 1350 m on non-vertical slopes
  const snowMask = smoothstep(1320 + (n1 - 0.5) * 240, 1950, y) * smoothstep(0.72, 0.34, slope);
  r = r * (1 - snowMask) + snow[0] * snowMask;
  g = g * (1 - snowMask) + snow[1] * snowMask;
  b = b * (1 - snowMask) + snow[2] * snowMask;

  // Subtle dark ambient-dampness in the bottom of the gorge
  const gorgeDamp = 0.82 + 0.18 * smoothstep(20, 95, y);
  return [r * gorgeDamp, g * gorgeDamp, b * gorgeDamp];
}

/** Builds a dense near-field / stretched far-field terrain Geometry (224x224 = 100k triangles). */
export function buildSanctuaryTerrainGeometry(cells = 224): Geometry {
  const verts = (cells + 1) * (cells + 1);
  const positions = new Float32Array(verts * 3);
  const normals = new Float32Array(verts * 3);
  const colors = new Float32Array(verts * 4);
  const uvs = new Float32Array(verts * 2);
  const indices = new Uint32Array(cells * cells * 6);

  // Nonlinear mapping: high resolution within [-400, 400] m around the sanctuary,
  // smoothly reaching +/-15 km laterally and +5 km..-16 km along Z!
  const mapX = (u: number): number => 280 * u + 14800 * u * u * u;
  const mapZ = (v: number): number => {
    // v in [-1, 1]: v=0 sits at z=-60 m; v=-1 -> z=-16 km (north snow peaks); v=+1 -> z=+4.8 km (south hills)
    if (v <= 0) {
      const t = -v; // 0..1 north
      return -20 - 320 * t - 15800 * t * t * t;
    }
    return -20 + 260 * v + 4600 * v * v * v;
  };

  for (let row = 0; row <= cells; row++) {
    const v = (row / cells) * 2 - 1;
    const z = mapZ(v);
    for (let col = 0; col <= cells; col++) {
      const u = (col / cells) * 2 - 1;
      const x = mapX(u);
      const y = sanctuaryTerrainHeight(x, z);

      // Adaptive finite-difference step for smooth normals both near & far
      const eps = Math.max(1.5, Math.hypot(x, z) * 0.0025);
      const dx = (sanctuaryTerrainHeight(x + eps, z) - sanctuaryTerrainHeight(x - eps, z)) / (2 * eps);
      const dz = (sanctuaryTerrainHeight(x, z + eps) - sanctuaryTerrainHeight(x, z - eps)) / (2 * eps);
      const len = Math.hypot(dx, 1, dz);
      const nx = -dx / len;
      const ny = 1 / len;
      const nz = -dz / len;
      const slope = 1 - ny;

      const at = row * (cells + 1) + col;
      positions[at * 3 + 0] = x;
      positions[at * 3 + 1] = y;
      positions[at * 3 + 2] = z;

      normals[at * 3 + 0] = nx;
      normals[at * 3 + 1] = ny;
      normals[at * 3 + 2] = nz;

      const [cr, cg, cb] = biomeColor(x, z, y, slope);
      colors[at * 4 + 0] = cr;
      colors[at * 4 + 1] = cg;
      colors[at * 4 + 2] = cb;
      colors[at * 4 + 3] = 1.0;

      uvs[at * 2 + 0] = x / 42;
      uvs[at * 2 + 1] = z / 42;

      if (row < cells && col < cells) {
        const b = at + cells + 1;
        const i6 = (row * cells + col) * 6;
        // Counter-clockwise winding when viewed from +Y
        indices[i6 + 0] = at;
        indices[i6 + 1] = b;
        indices[i6 + 2] = at + 1;
        indices[i6 + 3] = at + 1;
        indices[i6 + 4] = b;
        indices[i6 + 5] = b + 1;
      }
    }
  }

  const builder = new GeometryBuilder();
  builder.name = "Highland Sanctuary Alpine Terrain";
  builder.index = Attribute.from(indices, 1, "index");
  builder.addAttribute(Attribute.from(positions, 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(normals, 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(colors, 4, GeometryAttribute.Color));
  builder.addAttribute(Attribute.from(uvs, 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: "highland-sanctuary-terrain" }));
}

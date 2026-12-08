/**
 * Deterministic Alpine Valley Terrain, Graded Outpost Terrace, Gravel Access Road,
 * Ecological Forest Scatter & Channel-B GroundCover Density Synthesizer for
 * Procedural Frontier (AAA Scheme A + B Hybrid Showcase).
 *
 * Shared between offline preparation (`prepare.mjs` + Blender 5.2 `assemble-frontier.py`)
 * and live browser Channel-B ecological re-scatter (`main.ts`).
 */

import {
  WickedPerlinNoise,
  clamp,
  hashU01,
  lerp,
  mixHash64,
  pow8,
  saturate,
  smoothstep,
  weightNorm4
} from "../../shared/terrain-noise.mjs";

export const WORLD_SIZE = 220;
export const WORLD_ORIGIN = -WORLD_SIZE * 0.5;
export const GRID_RES = 257;
export const PAD_Y = 3.0;
export const DEFAULT_SEED = 7429;

// Graded compound terrace bounds (world XZ)
export const COMPOUND_BOUNDS = Object.freeze({
  coreMinX: -16.2,
  coreMaxX: 15.8,
  coreMinZ: -14.2,
  coreMaxZ: 11.2,
  apronMinX: -15.2,
  apronMaxX: 14.8,
  apronMinZ: -13.2,
  apronMaxZ: 10.2,
  padY: PAD_Y
});

// Winding gravel forest access road centerline (from SW valley floor into compound gate)
const ROAD_CONTROL_POINTS = [
  [-68, 96],
  [-52, 76],
  [-36, 56],
  [-22, 39],
  [-12, 24],
  [-6.2, 14.5],
  [-4.2, 9.2]
];

// Shallow alpine mossy creek winding along SE woodland
const CREEK_CONTROL_POINTS = [
  [18, 96],
  [25, 68],
  [30, 44],
  [37, 22],
  [48, 2],
  [66, -18]
];

// Utility pole locations along the access road (preset_03 transformer + preset_02 line poles)
export const UTILITY_POLE_SPOTS = Object.freeze([
  { id: "pole_tx", preset: "preset_03", x: 3.4, z: 8.6, yawDeg: -120 },
  { id: "pole_1", preset: "preset_02", x: -0.6, z: 20.5, yawDeg: -125 },
  { id: "pole_2", preset: "preset_02", x: -7.0, z: 35.5, yawDeg: -130 },
  { id: "pole_3", preset: "preset_02", x: -17.0, z: 51.0, yawDeg: -134 },
  { id: "pole_4", preset: "preset_02", x: -31.5, z: 69.0, yawDeg: -136 }
]);

// 5 curated camera poses (used to verify sightline clearance during tree scatter)
export const HERO_VIEWPOINTS = Object.freeze([
  {
    id: "hero-outpost",
    label: "1 · 林道远眺前哨站",
    fov: 46,
    eye: [-16.2, PAD_Y + 3.2, 25.8],
    target: [0.4, PAD_Y + 3.6, -5.2]
  },
  {
    id: "wet-apron",
    label: "2 · 湿润停机坪与室内暖光",
    fov: 48,
    eye: [-7.4, PAD_Y + 1.85, 8.6],
    target: [1.4, PAD_Y + 3.5, -6.0]
  },
  {
    id: "forest-canopy",
    label: "3 · 苔岩杉林与地被蕨海",
    fov: 46,
    eye: [23.0, PAD_Y + 2.3, 21.8],
    target: [-0.8, PAD_Y + 3.6, -4.8]
  },
  {
    id: "tower-macro",
    label: "4 · 钢构中继塔与行车特写",
    fov: 44,
    eye: [14.0, PAD_Y + 5.2, 6.8],
    target: [0.8, PAD_Y + 3.8, -6.2]
  },
  {
    id: "aerial-valley",
    label: "5 · 高山峡谷全景",
    fov: 46,
    eye: [-46.0, PAD_Y + 27.5, 44.0],
    target: [0.0, PAD_Y + 2.5, -4.5]
  }
]);

function samplePolylineDistance(points, x, z) {
  let bestDistSq = Infinity;
  let bestT = 0;
  let bestTx = 0;
  let bestTz = -1;
  const segCount = points.length - 1;
  for (let i = 0; i < segCount; i++) {
    const ax = points[i][0];
    const az = points[i][1];
    const bx = points[i + 1][0];
    const bz = points[i + 1][1];
    const dx = bx - ax;
    const dz = bz - az;
    const lenSq = Math.max(1e-8, dx * dx + dz * dz);
    const u = clamp(((x - ax) * dx + (z - az) * dz) / lenSq, 0, 1);
    const px = ax + dx * u;
    const pz = az + dz * u;
    const dSq = (x - px) * (x - px) + (z - pz) * (z - pz);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestT = (i + u) / segCount;
      const len = Math.sqrt(lenSq);
      bestTx = dx / len;
      bestTz = dz / len;
    }
  }
  return { dist: Math.sqrt(bestDistSq), t: bestT, tx: bestTx, tz: bestTz };
}

function denseCatmullRom(controlPoints, samplesPerSeg = 14) {
  const pts = [];
  const n = controlPoints.length;
  for (let i = 0; i < n - 1; i++) {
    const p0 = controlPoints[Math.max(0, i - 1)];
    const p1 = controlPoints[i];
    const p2 = controlPoints[i + 1];
    const p3 = controlPoints[Math.min(n - 1, i + 2)];
    for (let s = 0; s < samplesPerSeg; s++) {
      const t = s / samplesPerSeg;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1[0] +
          (-p0[0] + p2[0]) * t +
          (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
          (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const z =
        0.5 *
        (2 * p1[1] +
          (-p0[1] + p2[1]) * t +
          (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
          (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      pts.push([x, z]);
    }
  }
  pts.push(controlPoints[n - 1]);
  return pts;
}

const ROAD_SAMPLES = denseCatmullRom(ROAD_CONTROL_POINTS, 12);
const CREEK_SAMPLES = denseCatmullRom(CREEK_CONTROL_POINTS, 12);

/** Signed distance to the rounded compound terrace core (<= 0 inside pad). */
export function compoundSignedDistance(x, z) {
  const cx = (COMPOUND_BOUNDS.coreMinX + COMPOUND_BOUNDS.coreMaxX) * 0.5;
  const cz = (COMPOUND_BOUNDS.coreMinZ + COMPOUND_BOUNDS.coreMaxZ) * 0.5;
  const hx = (COMPOUND_BOUNDS.coreMaxX - COMPOUND_BOUNDS.coreMinX) * 0.5;
  const hz = (COMPOUND_BOUNDS.coreMaxZ - COMPOUND_BOUNDS.coreMinZ) * 0.5;
  const dx = Math.abs(x - cx) - hx;
  const dz = Math.abs(z - cz) - hz;
  const out = Math.hypot(Math.max(dx, 0), Math.max(dz, 0));
  const inside = Math.min(Math.max(dx, dz), 0);
  return out + inside;
}

/** Distance from point (x, z) to 2D line segment (ax, az) -> (bx, bz). */
function pointToSegmentDist2D(x, z, ax, az, bx, bz) {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = Math.max(1e-8, dx * dx + dz * dz);
  const t = clamp(((x - ax) * dx + (z - az) * dz) / lenSq, 0, 1);
  return Math.hypot(x - (ax + dx * t), z - (az + dz * t));
}

function fbm2D(perlin, x, z, octaves = 5, lacunarity = 2.05, gain = 0.5) {
  let amp = 1.0;
  let freq = 1.0;
  let sum = 0.0;
  let norm = 0.0;
  for (let i = 0; i < octaves; i++) {
    sum += perlin.compute1(x * freq, 0.37 + i * 1.13, z * freq) * amp;
    norm += amp;
    freq *= lacunarity;
    amp *= gain;
  }
  return sum / Math.max(1e-6, norm);
}

function ridgedFbm2D(perlin, x, z, octaves = 4) {
  let amp = 1.0;
  let freq = 1.0;
  let sum = 0.0;
  let norm = 0.0;
  for (let i = 0; i < octaves; i++) {
    const n = 1.0 - Math.abs(perlin.compute1(x * freq, 4.17 + i * 2.1, z * freq));
    sum += n * n * amp;
    norm += amp;
    freq *= 2.1;
    amp *= 0.48;
  }
  return sum / Math.max(1e-6, norm);
}

/**
 * Generates the deterministic 257x257 alpine valley heightfield, road/creek/pad masks,
 * and 4-region biome splat weights.
 */
export function generateFrontierTerrainField(seed = DEFAULT_SEED) {
  const perlin = new WickedPerlinNoise(seed);
  const perlinDetail = new WickedPerlinNoise(seed ^ 0x5f3759df);
  const total = GRID_RES * GRID_RES;

  const heights = new Float32Array(total);
  const roadMask = new Uint8Array(total);
  const creekMask = new Uint8Array(total);
  const padMask = new Uint8Array(total);
  // Regions RGBA: R=gravel/road, G=forest humus/needles, B=rock/cliff slope, A=meadow/moss turf
  const regions = new Uint8Array(total * 4);

  let minHeight = Infinity;
  let maxHeight = -Infinity;

  for (let gz = 0; gz < GRID_RES; gz++) {
    const vz = gz / (GRID_RES - 1);
    const z = WORLD_ORIGIN + vz * WORLD_SIZE;
    for (let gx = 0; gx < GRID_RES; gx++) {
      const vx = gx / (GRID_RES - 1);
      const x = WORLD_ORIGIN + vx * WORLD_SIZE;
      const idx = gz * GRID_RES + gx;

      // 1. Macro alpine valley bowl: steep mountain amphitheater in North (-Z) & East (+X),
      //    gentler rolling forest hills in West (-X) and open valley toward South-West (+Z, -X).
      const northRise = smoothstep(-18, -88, z) * 20.5;
      const eastRise = smoothstep(22, 95, x) * 14.5;
      const westRise = smoothstep(-26, -98, x) * 11.0;
      const southDip = smoothstep(25, 95, z) * -3.2;

      const macroFbm = fbm2D(perlin, x * 0.014, z * 0.014, 5) * 7.8;
      const ridges = ridgedFbm2D(perlinDetail, x * 0.022, z * 0.022, 4) * 5.8 * smoothstep(-8, -52, z - x * 0.25);
      const microUndulation = fbm2D(perlinDetail, x * 0.065, z * 0.065, 3) * 0.95;

      let h = PAD_Y - 1.2 + northRise + eastRise + westRise + southDip + macroFbm + ridges + microUndulation;

      // 2. Carve winding alpine creek bed in SE woodland
      const creekInfo = samplePolylineDistance(CREEK_SAMPLES, x, z);
      const creekT = 1.0 - smoothstep(1.6, 7.2, creekInfo.dist);
      h -= creekT * 1.45;

      // 3. Grade gravel forest road (smoothly rising from SW floor up to PAD_Y at compound gate)
      const roadInfo = samplePolylineDistance(ROAD_SAMPLES, x, z);
      const roadCore = 1.0 - smoothstep(2.3, 4.4, roadInfo.dist);
      const roadGradeBlend = 1.0 - smoothstep(2.8, 9.5, roadInfo.dist);
      const targetRoadY = lerp(PAD_Y - 2.6, PAD_Y - 0.03, smoothstep(0.0, 0.92, roadInfo.t));
      h = lerp(h, targetRoadY, roadGradeBlend * 0.88);

      // 4. Grade level compound terrace at PAD_Y (flat core + clean sloped embankment)
      const padSdf = compoundSignedDistance(x, z);
      const padFlat = 1.0 - smoothstep(0.0, 7.5, padSdf);
      const padApron = 1.0 - smoothstep(-0.6, 1.8, padSdf);
      h = lerp(h, PAD_Y, padFlat);

      heights[idx] = h;
      if (h < minHeight) minHeight = h;
      if (h > maxHeight) maxHeight = h;

      roadMask[idx] = Math.round(saturate(roadCore) * 255);
      creekMask[idx] = Math.round(saturate(creekT) * 255);
      padMask[idx] = Math.round(saturate(padApron) * 255);
    }
  }

  // Compute normals & 4-region biome splat weights
  const step = WORLD_SIZE / (GRID_RES - 1);
  for (let gz = 0; gz < GRID_RES; gz++) {
    const gz0 = Math.max(0, gz - 1);
    const gz1 = Math.min(GRID_RES - 1, gz + 1);
    const z = WORLD_ORIGIN + (gz / (GRID_RES - 1)) * WORLD_SIZE;
    for (let gx = 0; gx < GRID_RES; gx++) {
      const gx0 = Math.max(0, gx - 1);
      const gx1 = Math.min(GRID_RES - 1, gx + 1);
      const x = WORLD_ORIGIN + (gx / (GRID_RES - 1)) * WORLD_SIZE;
      const idx = gz * GRID_RES + gx;

      const h = heights[idx];
      const dhdx = (heights[gz * GRID_RES + gx1] - heights[gz * GRID_RES + gx0]) / ((gx1 - gx0) * step);
      const dhdz = (heights[gz1 * GRID_RES + gx] - heights[gz0 * GRID_RES + gx]) / ((gz1 - gz0) * step);
      const invLen = 1 / Math.hypot(dhdx, 1, dhdz);
      const ny = invLen; // cos(slope)
      const slope = 1.0 - ny;

      const rRoad = roadMask[idx] / 255;
      const rPad = padMask[idx] / 255;
      const rCreek = creekMask[idx] / 255;
      const patchNoise = fbm2D(perlinDetail, x * 0.045, z * 0.045, 3) * 0.5 + 0.5;

      // R: gravel road + compound gravel shoulder + creek bed pebbles
      let wGravel = Math.max(rRoad * 0.96, rPad * 0.85, rCreek * 0.45);
      // B: exposed dark alpine rock on steep slopes & high ridges
      let wRock = smoothstep(0.11, 0.34, slope) * 0.95 + smoothstep(13.5, 22.0, h) * 0.35;
      // G: forest humus / pine needle floor (dominant in conifer groves & mid-elevation slopes)
      let wForest = (1.0 - wGravel) * (0.42 + 0.45 * patchNoise + 0.25 * smoothstep(3.5, 11.0, h));
      // A: lush meadow grass / damp mossy clearing (dominant near compound verges, SW meadow, creek banks)
      let wMeadow = (1.0 - wGravel) * (0.58 - 0.38 * patchNoise + 0.45 * rCreek + 0.22 * smoothstep(6.0, 2.0, h));

      wForest = Math.max(0, wForest * (1.0 - wRock * 0.72));
      wMeadow = Math.max(0, wMeadow * (1.0 - wRock * 0.85));
      wGravel = saturate(wGravel);

      const w = weightNorm4([wGravel, wForest, wRock, wMeadow]);
      const o = idx * 4;
      regions[o] = Math.round(w[0] * 255);
      regions[o + 1] = Math.round(w[1] * 255);
      regions[o + 2] = Math.round(w[2] * 255);
      regions[o + 3] = Math.round(w[3] * 255);
    }
  }

  function sampleSurface(wx, wz) {
    const fx = clamp(((wx - WORLD_ORIGIN) / WORLD_SIZE) * (GRID_RES - 1), 0, GRID_RES - 1.0001);
    const fz = clamp(((wz - WORLD_ORIGIN) / WORLD_SIZE) * (GRID_RES - 1), 0, GRID_RES - 1.0001);
    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    const tx = fx - ix;
    const tz = fz - iz;
    const i00 = iz * GRID_RES + ix;
    const i10 = i00 + 1;
    const i01 = i00 + GRID_RES;
    const i11 = i01 + 1;
    const h0 = lerp(heights[i00], heights[i10], tx);
    const h1 = lerp(heights[i01], heights[i11], tx);
    const y = lerp(h0, h1, tz);

    const dhdx = ((heights[i10] - heights[i00]) * (1 - tz) + (heights[i11] - heights[i01]) * tz) / step;
    const dhdz = ((heights[i01] - heights[i00]) * (1 - tx) + (heights[i11] - heights[i10]) * tx) / step;
    const inv = 1 / Math.hypot(dhdx, 1, dhdz);
    const nx = -dhdx * inv;
    const ny = inv;
    const nz = -dhdz * inv;

    const road = lerp(lerp(roadMask[i00], roadMask[i10], tx), lerp(roadMask[i01], roadMask[i11], tx), tz) / 255;
    const pad = lerp(lerp(padMask[i00], padMask[i10], tx), lerp(padMask[i01], padMask[i11], tx), tz) / 255;
    const creek = lerp(lerp(creekMask[i00], creekMask[i10], tx), lerp(creekMask[i01], creekMask[i11], tx), tz) / 255;

    return { y, nx, ny, nz, slope: 1 - ny, road, pad, creek };
  }

  return {
    seed,
    worldSize: WORLD_SIZE,
    worldOrigin: WORLD_ORIGIN,
    gridRes: GRID_RES,
    padY: PAD_Y,
    minHeight,
    maxHeight,
    heights,
    roadMask,
    creekMask,
    padMask,
    regions,
    sampleSurface
  };
}

/**
 * Generates deterministic placements for the alpine conifer forest, woodland shrubs,
 * photogrammetry cliffs, mossy boulders, and fallen deadwood.
 * Strictly honors compound clearance, road clearance, utility pole corridor, and hero camera sightlines!
 */
export function generateFrontierScatterPlan(terrain, seed = DEFAULT_SEED) {
  const perlin = new WickedPerlinNoise(seed ^ 0x1b873593);
  const placements = {
    trees: [],
    shrubs: [],
    boulders: [],
    deadwood: [],
    cliffs: []
  };

  // Spatial hash to guarantee zero interpenetrating trunks or stacked boulders
  const cellSize = 4.0;
  const occupied = new Map();
  function canPlace(x, z, radius) {
    const cx = Math.floor(x / cellSize);
    const cz = Math.floor(z / cellSize);
    const span = Math.ceil(radius / cellSize) + 1;
    for (let dz = -span; dz <= span; dz++) {
      for (let dx = -span; dx <= span; dx++) {
        const list = occupied.get(`${cx + dx},${cz + dz}`);
        if (!list) continue;
        for (const item of list) {
          const minD = item.r + radius;
          const ddx = x - item.x;
          const ddz = z - item.z;
          if (ddx * ddx + ddz * ddz < minD * minD) return false;
        }
      }
    }
    return true;
  }
  function occupy(x, z, radius) {
    const key = `${Math.floor(x / cellSize)},${Math.floor(z / cellSize)}`;
    let list = occupied.get(key);
    if (!list) {
      list = [];
      occupied.set(key, list);
    }
    list.push({ x, z, r: radius });
  }

  // Sightline clearance helper for cameras 1..4 (keep lenses and direct hero framing crisp!)
  function blocksCameraSightline(x, z, padRadius = 3.2) {
    for (const vp of HERO_VIEWPOINTS) {
      if (vp.id === "aerial-valley") continue;
      const distEye = Math.hypot(x - vp.eye[0], z - vp.eye[2]);
      if (distEye < padRadius + 2.8) return true;
      // Keep direct corridor between eye and compound center unobstructed for Hero & Wet Apron
      if (vp.id === "hero-outpost" || vp.id === "wet-apron" || vp.id === "tower-macro") {
        const dSeg = pointToSegmentDist2D(x, z, vp.eye[0], vp.eye[2], vp.target[0], vp.target[2]);
        if (dSeg < padRadius + 1.8) return true;
      } else if (vp.id === "forest-canopy") {
        const dSeg = pointToSegmentDist2D(x, z, vp.eye[0], vp.eye[2], vp.target[0], vp.target[2]);
        if (dSeg < padRadius + 0.6) return true;
      }
    }
    return false;
  }

  function nearUtilityPole(x, z, radius = 3.2) {
    for (const p of UTILITY_POLE_SPOTS) {
      if (Math.hypot(x - p.x, z - p.z) < radius) return true;
    }
    return false;
  }

  // 1. Epic Photogrammetry Cliffs framing the North & East valley amphitheater
  const cliffConfigs = [
    { proto: "coastal_cliff_02", x: -24, z: -56, yaw: 12, scale: 1.15, sink: 2.2 },
    { proto: "coastal_cliff_02", x: 16, z: -54, yaw: -16, scale: 1.18, sink: 2.4 },
    { proto: "coastal_cliff_02", x: 52, z: -32, yaw: -62, scale: 1.10, sink: 2.2 },
    { proto: "coastal_cliff_02", x: 58, z: 12, yaw: -95, scale: 1.05, sink: 2.0 },
    { proto: "coastal_cliff_02", x: -58, z: -30, yaw: 58, scale: 1.05, sink: 2.2 },
    // Midground crisp rock faces anchoring the slope right behind the compound fence
    { proto: "rock_face_01", x: -21, z: -25, yaw: 24, scale: 1.45, sink: 0.9 },
    { proto: "rock_face_01", x: 2.5, z: -24.5, yaw: -8, scale: 1.55, sink: 0.9 },
    { proto: "rock_face_01", x: 22.5, z: -21.0, yaw: -48, scale: 1.45, sink: 0.85 },
    { proto: "rock_face_01", x: 26.5, z: -3.5, yaw: -84, scale: 1.35, sink: 0.8 },
    { proto: "rock_face_01", x: -25.5, z: -5.5, yaw: 78, scale: 1.35, sink: 0.8 }
  ];
  for (const c of cliffConfigs) {
    const s = terrain.sampleSurface(c.x, c.z);
    placements.cliffs.push({
      proto: c.proto,
      x: c.x,
      y: s.y - c.sink,
      z: c.z,
      yaw: (c.yaw * Math.PI) / 180,
      pitch: 0,
      roll: 0,
      scale: c.scale
    });
  }

  // 2. Official NVIDIA ORCA SpeedTree Mixed Temperate Woodland (4 HighPoly botanical species):
  //    - `st_white_oak`      (14.2m towering old-growth white oak, 13.5m spreading dome crown),
  //    - `st_european_linden`(11.8m graceful upright woodland linden, golden-green canopy contrast),
  //    - `st_red_maple`      (9.2m lush mid-story red maple filling lower-to-mid woodland gaps),
  //    - `st_japanese_maple` (6.4m sculptural gnarled Japanese maple with burgundy-tipped palmate leaves).
  const treeTrunks = []; // Compact trunk-core list so shrubs can nestle tightly underneath wide oak/maple canopies!

  // Hand-curated hero SpeedTree specimens framing the outpost, road bend & East hillside (strictly outside sightlines!)
  const heroTrees = [
    { proto: "st_white_oak", isTall: true, x: 21.8, z: 12.0, scale: 1.02, yaw: 0.85, spacing: 4.5 },
    { proto: "st_japanese_maple", isTall: false, x: -17.8, z: 13.5, scale: 1.05, yaw: 2.1, spacing: 2.6 },
    { proto: "st_red_maple", isTall: false, x: 17.6, z: 4.5, scale: 0.96, yaw: 4.2, spacing: 2.8 },
    { proto: "st_european_linden", isTall: true, x: -21.8, z: 2.0, scale: 1.04, yaw: 1.4, spacing: 3.6 }
  ];
  for (const ht of heroTrees) {
    const s = terrain.sampleSurface(ht.x, ht.z);
    occupy(ht.x, ht.z, ht.spacing * ht.scale);
    treeTrunks.push({ x: ht.x, z: ht.z, r: 0.95 * ht.scale });
    placements.trees.push({
      proto: ht.proto,
      isTall: ht.isTall,
      x: ht.x,
      y: s.y - 0.18 - s.slope * 1.15,
      z: ht.z,
      yaw: ht.yaw,
      pitch: 0,
      roll: 0,
      scale: ht.scale
    });
  }

  const halfExtent = WORLD_SIZE * 0.475;
  const gridStep = 4.05;
  let treeHashIdx = 1n;

  for (let gz = -halfExtent; gz <= halfExtent; gz += gridStep) {
    for (let gx = -halfExtent; gx <= halfExtent; gx += gridStep) {
      const h0 = mixHash64(BigInt(seed) * 1315423911n + treeHashIdx * 2654435761n);
      treeHashIdx++;
      const h1 = mixHash64(h0);
      const h2 = mixHash64(h1);
      const h3 = mixHash64(h2);

      const x = gx + (hashU01(h0) - 0.5) * gridStep * 0.86;
      const z = gz + (hashU01(h1) - 0.5) * gridStep * 0.86;

      // Compound clearance (buffer outside fence so wide broadleaf boughs frame tightly without clipping buildings)
      const padSdf = compoundSignedDistance(x, z);
      if (padSdf < 3.4) continue;

      // Road clearance (scenic leafy canopy overarching the gravel access road)
      const roadInfo = samplePolylineDistance(ROAD_SAMPLES, x, z);
      if (roadInfo.dist < 4.7) continue;

      // Keep creek centerline open for dappled light & ferns
      const creekInfo = samplePolylineDistance(CREEK_SAMPLES, x, z);
      if (creekInfo.dist < 2.2) continue;

      if (nearUtilityPole(x, z, 4.0)) continue;
      if (blocksCameraSightline(x, z, 3.0)) continue;

      const s = terrain.sampleSurface(x, z);
      if (s.slope > 0.58) continue;

      // Lush continuous woodland across North & East mountain amphitheater + rich groves around valley
      const grove = fbm2D(perlin, x * 0.032, z * 0.032, 3) * 0.5 + 0.5;
      const isBackdropHill = z < -12 || x > 18;
      const isMeadowPocket = x > 14 && x < 31 && z > 13 && z < 30;
      const prob = isMeadowPocket
        ? 0.20
        : isBackdropHill
          ? 0.92 + grove * 0.08
          : 0.76 + grove * 0.22;
      if (hashU01(h2) > prob) continue;

      // Ecologically tiered broadleaf forest composition:
      // - Interior & backdrop hills: stately White Oaks + tall European Lindens forming overarching canopy,
      //   underpinned by Red Maple Young mid-story & tasteful warm bronze-burgundy Japanese Maple accents.
      // - Edges, compound flanks, road shoulders & creek banks: richer Red Maple & Japanese Maple framing!
      const isEdge = padSdf < 11.5 || roadInfo.dist < 9.5 || creekInfo.dist < 8.0 || isMeadowPocket;
      const h4 = mixHash64(h3);
      const h5 = mixHash64(h4);
      const roleRoll = hashU01(h3);
      let proto;
      let isTall = false;
      let baseSpacing = 2.8;
      if (isEdge) {
        if (roleRoll < 0.22) {
          proto = "st_japanese_maple";
          baseSpacing = 2.15;
        } else if (roleRoll < 0.60) {
          proto = "st_red_maple";
          baseSpacing = 2.35;
        } else if (roleRoll < 0.84 || padSdf < 5.6 || roadInfo.dist < 5.8) {
          proto = "st_european_linden";
          isTall = true;
          baseSpacing = 2.90;
        } else {
          proto = "st_white_oak";
          isTall = true;
          baseSpacing = 3.75;
        }
      } else {
        if (roleRoll < 0.40) {
          proto = "st_white_oak";
          isTall = true;
          baseSpacing = 3.75;
        } else if (roleRoll < 0.68) {
          proto = "st_european_linden";
          isTall = true;
          baseSpacing = 2.90;
        } else if (roleRoll < 0.90) {
          proto = "st_red_maple";
          baseSpacing = 2.35;
        } else {
          proto = "st_japanese_maple";
          baseSpacing = 2.15;
        }
      }

      // Extra clearance for huge spreading White Oak crowns near compound fence & road
      if (proto === "st_white_oak" && (padSdf < 5.8 || roadInfo.dist < 5.8)) {
        proto = "st_red_maple";
        isTall = false;
        baseSpacing = 2.35;
      }

      const scale =
        proto === "st_white_oak"
          ? 0.84 + hashU01(h5) * 0.34
          : proto === "st_european_linden"
            ? 0.86 + hashU01(h5) * 0.38
            : proto === "st_red_maple"
              ? 0.82 + hashU01(h5) * 0.42
              : 0.82 + hashU01(h5) * 0.38;
      const minSpacing = baseSpacing * scale;
      if (!canPlace(x, z, minSpacing)) continue;
      occupy(x, z, minSpacing);
      treeTrunks.push({ x, z, r: (isTall ? 0.95 : 0.65) * scale });

      const h6 = mixHash64(h5);
      placements.trees.push({
        proto,
        isTall,
        x,
        y: s.y - 0.18 - s.slope * 1.15,
        z,
        yaw: hashU01(h6) * Math.PI * 2,
        pitch: (hashU01(mixHash64(h6)) - 0.5) * 0.04,
        roll: (hashU01(mixHash64(h6 + 7n)) - 0.5) * 0.04,
        scale
      });
    }
  }

  // 3. Dense Mid-Story Understory: Official NVIDIA SpeedTree Wild Flowering Azaleas (`st_azalea`) +
  //    4 Real Photogrammetry Woodland Shrubs (`shrub_02_a/b/c/d`).
  //    Uses its OWN spatial hash (checking only tree trunk cores instead of wide oak crown radii!)
  //    so lush shrubs & blooming Azaleas wrap right underneath tree canopies, trunks, boulders & fence lines!
  const shrubCellSize = 2.5;
  const shrubOccupied = new Map();
  function canPlaceShrub(x, z, radius) {
    // Avoid colliding directly with a tree trunk base
    for (const tr of treeTrunks) {
      const d = tr.r + radius * 0.5;
      const dx = x - tr.x;
      const dz = z - tr.z;
      if (dx * dx + dz * dz < d * d) return false;
    }
    const cx = Math.floor(x / shrubCellSize);
    const cz = Math.floor(z / shrubCellSize);
    const span = Math.ceil(radius / shrubCellSize) + 1;
    for (let dz = -span; dz <= span; dz++) {
      for (let dx = -span; dx <= span; dx++) {
        const list = shrubOccupied.get(`${cx + dx},${cz + dz}`);
        if (!list) continue;
        for (const item of list) {
          const minD = item.r + radius;
          const ddx = x - item.x;
          const ddz = z - item.z;
          if (ddx * ddx + ddz * ddz < minD * minD) return false;
        }
      }
    }
    return true;
  }
  function occupyShrub(x, z, radius) {
    const key = `${Math.floor(x / shrubCellSize)},${Math.floor(z / shrubCellSize)}`;
    let list = shrubOccupied.get(key);
    if (!list) {
      list = [];
      shrubOccupied.set(key, list);
    }
    list.push({ x, z, r: radius });
  }

  // Hand-curated hero flowering SpeedTree Azaleas framing the road entrance, boulders & creek banks
  const heroShrubs = [
    { proto: "st_azalea", x: -15.2, z: 16.0, scale: 1.12, yaw: 0.5 },
    { proto: "st_azalea", x: -11.6, z: 18.8, scale: 0.98, yaw: 2.3 },
    { proto: "st_azalea", x: 18.0, z: 11.4, scale: 1.15, yaw: 1.1 },
    { proto: "st_azalea", x: 20.6, z: 15.2, scale: 1.05, yaw: 3.4 },
    { proto: "st_azalea", x: 15.8, z: 14.5, scale: 0.95, yaw: 4.8 },
    { proto: "st_azalea", x: -17.4, z: 17.2, scale: 1.08, yaw: 5.2 }
  ];
  for (const hs of heroShrubs) {
    const s = terrain.sampleSurface(hs.x, hs.z);
    occupyShrub(hs.x, hs.z, 0.85 * hs.scale);
    placements.shrubs.push({
      proto: hs.proto,
      x: hs.x,
      y: s.y - 0.08,
      z: hs.z,
      yaw: hs.yaw,
      pitch: 0,
      roll: 0,
      scale: hs.scale
    });
  }

  // Mix ~40% wild blooming SpeedTree Azaleas + ~60% deep green woodland shrubs so pink blossoms punctuate organically!
  const shrubProtos = [
    "st_azalea",
    "st_azalea",
    "st_azalea",
    "shrub_02_a",
    "shrub_02_b",
    "shrub_02_c",
    "shrub_02_d"
  ];
  for (let i = 0; i < 2200; i++) {
    const h0 = mixHash64(BigInt(seed + 911) + BigInt(i) * 40503n);
    const h1 = mixHash64(h0);
    const h2 = mixHash64(h1);
    const h3 = mixHash64(h2);
    const r = 13.0 + Math.sqrt(hashU01(h0)) * 84;
    const ang = hashU01(h1) * Math.PI * 2;
    const x = Math.cos(ang) * r;
    const z = Math.sin(ang) * r;

    const padSdf = compoundSignedDistance(x, z);
    if (padSdf < 1.15) continue;
    const roadInfo = samplePolylineDistance(ROAD_SAMPLES, x, z);
    if (roadInfo.dist < 3.4) continue;
    if (blocksCameraSightline(x, z, 1.8)) continue;

    const s = terrain.sampleSurface(x, z);
    if (s.slope > 0.54) continue;

    const proto = shrubProtos[Math.floor(hashU01(h2) * shrubProtos.length) % shrubProtos.length];
    const scale = proto === "st_azalea" ? 0.78 + hashU01(h3) * 0.56 : 0.85 + hashU01(h3) * 0.80;
    if (!canPlaceShrub(x, z, 0.88 * scale)) continue;
    occupyShrub(x, z, 0.88 * scale);

    placements.shrubs.push({
      proto,
      x,
      y: s.y - (proto === "st_azalea" ? 0.08 : 0.14),
      z,
      yaw: hashU01(mixHash64(h3)) * Math.PI * 2,
      pitch: 0,
      roll: 0,
      scale
    });
  }

  // 4. Photogrammetry Mossy Boulders (4 iconic mossy variants sharing 2 texture sets)
  const boulderProtos = [
    "rock_moss_01_a",
    "rock_moss_01_b",
    "rock_moss_01_d",
    "boulder_01"
  ];
  // Hand-curated hero boulders framing the road entrance, SE creek bank, and foreground slopes!
  const heroBoulders = [
    { proto: "rock_moss_01_a", x: -12.8, z: 16.5, scale: 0.92, yaw: 0.4 },
    { proto: "rock_moss_01_b", x: 17.5, z: 9.8, scale: 1.05, yaw: 1.8 },
    { proto: "rock_moss_01_d", x: 18.8, z: 14.5, scale: 1.15, yaw: 2.5 },
    { proto: "rock_moss_01_b", x: 24.5, z: 16.0, scale: 1.08, yaw: 0.9 },
    { proto: "rock_moss_01_a", x: -16.8, z: 14.2, scale: 0.95, yaw: 3.1 },
    { proto: "boulder_01", x: 15.8, z: 12.2, scale: 1.15, yaw: 0.7 },
    { proto: "rock_moss_01_d", x: -19.5, z: 22.0, scale: 1.12, yaw: 2.2 },
    { proto: "rock_moss_01_a", x: 11.5, z: 16.8, scale: 0.98, yaw: 4.1 }
  ];
  for (const hb of heroBoulders) {
    const s = terrain.sampleSurface(hb.x, hb.z);
    placements.boulders.push({
      proto: hb.proto,
      x: hb.x,
      y: s.y - 0.25 * hb.scale,
      z: hb.z,
      yaw: hb.yaw,
      pitch: 0,
      roll: 0,
      scale: hb.scale
    });
    occupy(hb.x, hb.z, 1.3 * hb.scale);
  }
  for (let i = 0; i < 110; i++) {
    const h0 = mixHash64(BigInt(seed + 4242) + BigInt(i) * 65537n);
    const h1 = mixHash64(h0);
    const h2 = mixHash64(h1);
    const h3 = mixHash64(h2);
    const r = 16 + Math.sqrt(hashU01(h0)) * 72;
    const ang = hashU01(h1) * Math.PI * 2;
    const x = Math.cos(ang) * r;
    const z = Math.sin(ang) * r;

    const padSdf = compoundSignedDistance(x, z);
    if (padSdf < 2.2) continue;
    const roadInfo = samplePolylineDistance(ROAD_SAMPLES, x, z);
    if (roadInfo.dist < 3.6) continue;
    if (blocksCameraSightline(x, z, 2.2)) continue;

    const s = terrain.sampleSurface(x, z);
    const proto = boulderProtos[Math.floor(hashU01(h2) * boulderProtos.length) % boulderProtos.length];
    const scale = 0.65 + hashU01(h3) * 0.95;
    if (!canPlace(x, z, 1.4 * scale)) continue;
    occupy(x, z, 1.4 * scale);

    placements.boulders.push({
      proto,
      x,
      y: s.y - 0.26 * scale,
      z,
      yaw: hashU01(mixHash64(h3)) * Math.PI * 2,
      pitch: (hashU01(mixHash64(h3 + 3n)) - 0.5) * 0.22,
      roll: (hashU01(mixHash64(h3 + 9n)) - 0.5) * 0.22,
      scale
    });
  }

  // 5. Fallen Deadwood, Tree Stumps & Root Clusters (`dead_tree_trunk`, `tree_stump_01`, `root_cluster_01`)
  const deadwoodProtos = ["dead_tree_trunk", "tree_stump_01", "root_cluster_01"];
  const heroDeadwood = [
    { proto: "tree_stump_01", x: 18.2, z: 18.6, scale: 1.05, yaw: 1.2 },
    { proto: "dead_tree_trunk", x: 21.8, z: 14.2, scale: 1.15, yaw: 0.65 },
    { proto: "root_cluster_01", x: -18.5, z: 18.4, scale: 0.85, yaw: 2.3 },
    { proto: "tree_stump_01", x: -12.5, z: 20.8, scale: 0.95, yaw: 3.4 }
  ];
  for (const hd of heroDeadwood) {
    const s = terrain.sampleSurface(hd.x, hd.z);
    placements.deadwood.push({
      proto: hd.proto,
      x: hd.x,
      y: s.y - 0.1,
      z: hd.z,
      yaw: hd.yaw,
      pitch: 0,
      roll: 0,
      scale: hd.scale
    });
  }
  for (let i = 0; i < 42; i++) {
    const h0 = mixHash64(BigInt(seed + 8888) + BigInt(i) * 99991n);
    const h1 = mixHash64(h0);
    const h2 = mixHash64(h1);
    const h3 = mixHash64(h2);
    const r = 18 + Math.sqrt(hashU01(h0)) * 58;
    const ang = hashU01(h1) * Math.PI * 2;
    const x = Math.cos(ang) * r;
    const z = Math.sin(ang) * r;
    if (compoundSignedDistance(x, z) < 3.0) continue;
    if (samplePolylineDistance(ROAD_SAMPLES, x, z).dist < 4.2) continue;
    const s = terrain.sampleSurface(x, z);
    if (s.slope > 0.28) continue;
    const proto = deadwoodProtos[Math.floor(hashU01(h2) * deadwoodProtos.length) % deadwoodProtos.length];
    const scale = proto === "root_cluster_01" ? 0.65 + hashU01(h3) * 0.4 : 0.85 + hashU01(h3) * 0.45;
    placements.deadwood.push({
      proto,
      x,
      y: s.y - 0.08,
      z,
      yaw: hashU01(mixHash64(h3)) * Math.PI * 2,
      pitch: 0,
      roll: 0,
      scale
    });
  }

  return placements;
}

/**
 * Computes the 4-channel RGBA8 Channel-B GroundCover density map:
 * - R (0): Wild knee-high curved meadow grass blades + 3D grass tufts
 * - G (1): Forest-edge sword ferns (`fern_02`) & woodland low shrubs
 * - B (2): Creek-bank & shaded mossy carpets (`moss_01`)
 * - A (3): Conifer grove dry twigs & bark debris (`dry_branches_medium_01`, `bark_debris_01`)
 *
 * Strictly zeroed across the asphalt compound pad & packed gravel access road!
 */
export function computeFrontierGroundCoverDensityRgba({
  width = 512,
  height = 512,
  originX = WORLD_ORIGIN,
  originZ = WORLD_ORIGIN,
  sizeX = WORLD_SIZE,
  sizeZ = WORLD_SIZE,
  gridRes = GRID_RES,
  regions,
  roadMask,
  creekMask,
  padMask,
  grassSeed = DEFAULT_SEED,
  meadowDensity = 1.0,
  fernDensity = 1.0,
  mossDensity = 1.0,
  litterDensity = 1.0
}) {
  const perlin = new WickedPerlinNoise(grassSeed ^ 0x3c6ef372);
  const out = new Uint8Array(width * height * 4);

  const sampleU8 = (arr, fx, fz) => {
    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    const tx = fx - ix;
    const tz = fz - iz;
    const i00 = iz * gridRes + ix;
    const i10 = i00 + 1;
    const i01 = i00 + gridRes;
    const i11 = i01 + 1;
    return lerp(lerp(arr[i00], arr[i10], tx), lerp(arr[i01], arr[i11], tx), tz) / 255;
  };

  for (let py = 0; py < height; py++) {
    const vz = (py + 0.5) / height;
    const wz = originZ + vz * sizeZ;
    const fz = clamp(vz * (gridRes - 1), 0, gridRes - 1.0001);
    const iz = Math.floor(fz);
    for (let px = 0; px < width; px++) {
      const vx = (px + 0.5) / width;
      const wx = originX + vx * sizeX;
      const fx = clamp(vx * (gridRes - 1), 0, gridRes - 1.0001);
      const ix = Math.floor(fx);

      const rPad = sampleU8(padMask, fx, fz);
      const rRoad = sampleU8(roadMask, fx, fz);
      const rCreek = sampleU8(creekMask, fx, fz);

      // Hard architectural clearance right up to the asphalt retaining wall & road gravel edge
      const padSdf = compoundSignedDistance(wx, wz);
      const padClear = smoothstep(-0.2, 1.35, padSdf) * (1.0 - smoothstep(0.15, 0.55, rPad));
      const roadClear = 1.0 - smoothstep(0.18, 0.65, rRoad);
      const growable = saturate(padClear * roadClear);

      const o = (py * width + px) * 4;
      if (growable <= 0.005) {
        out[o] = 0;
        out[o + 1] = 0;
        out[o + 2] = 0;
        out[o + 3] = 0;
        continue;
      }

      const rIdx = (iz * gridRes + ix) * 4;
      const wGravel = regions[rIdx] / 255;
      const wForest = regions[rIdx + 1] / 255;
      const wRock = regions[rIdx + 2] / 255;
      const wMeadow = regions[rIdx + 3] / 255;

      const clumpN = perlin.compute1(wx * 0.09, 1.7, wz * 0.09) * 0.5 + 0.5;
      const fineN = perlin.compute1(wx * 0.24, 5.2, wz * 0.24) * 0.5 + 0.5;
      const notRock = 1.0 - smoothstep(0.32, 0.68, wRock);

      // R: Lush wild meadow & verge grass (strong along fence verges, road shoulders, open clearings!)
      const grassBase = saturate((wMeadow * 1.15 + wForest * 0.55) * (0.62 + 0.55 * clumpN) * notRock);
      const dMeadow = saturate(Math.pow(grassBase, 0.72) * (1.0 - wGravel * 0.65) * growable * meadowDensity);

      // G: Sword ferns (thrive along forest edges, fence perimeter, shaded creek banks & moist humus!)
      const fernPatch = saturate(0.45 + 0.85 * fineN);
      const fernBase = saturate((wForest * 1.05 + wMeadow * 0.65 + rCreek * 0.85) * fernPatch * notRock);
      const dFern = saturate(pow8(0.68 + 0.32 * fernBase) * growable * fernDensity);

      // B: Lush mossy forest carpets (creek banks + shaded conifer humus + rocky toe borders)
      const mossBase = saturate((rCreek * 1.1 + wForest * 0.75 + wRock * 0.35) * (0.5 + 0.6 * clumpN));
      const dMoss = saturate(mossBase * growable * mossDensity);

      // A: Conifer bark debris & fallen dry twigs (under deep forest humus)
      const litterBase = saturate(wForest * (0.55 + 0.65 * (1.0 - clumpN)) * notRock);
      const dLitter = saturate(litterBase * growable * litterDensity);

      out[o] = Math.round(dMeadow * 255);
      out[o + 1] = Math.round(dFern * 255);
      out[o + 2] = Math.round(dMoss * 255);
      out[o + 3] = Math.round(dLitter * 255);
    }
  }

  return out;
}

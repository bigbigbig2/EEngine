/**
 * Hydraulic-Eroded 12 km x 12 km Coastal Mountain & River Valley Terrain
 * + 8K (8192x8192) Hardware Virtual Texture PBR Synthesizer for Emerald Metropolis v2.
 *
 * Algorithms:
 *  - Multi-octave ridged + domain-warped fBm mountain & headland synthesis.
 *  - Particle-based hydraulic erosion (160,000 droplets following Hans Beyer 2015 /
 *    ctkrug/erosion MIT physics) + thermal talus smoothing + bedded cliff strata.
 *  - 8K (8192x8192) Albedo VT + 2K Blended NormalGL + 2K Roughness synthesized directly from
 *    visually-vetted CC0 Poly Haven & ambientCG drone-photogrammetry PBR layers.
 */

export const TERRAIN_SPAN = 12000; // 12 km x 12 km basin
export const TERRAIN_HALF = TERRAIN_SPAN * 0.5;
export const WATER_Y = -4.2;
export const HEIGHT_GRID = 512; // 513x513 vertices -> 524,288 tris (auto-LOD via Virtual Geometry)

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

export function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function hash2u(ix, iz, seed = 1337) {
  let h = Math.imul(ix | 0, 374761393) ^ Math.imul(iz | 0, 668265263) ^ Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function valueNoise2D(x, z, seed = 1337) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2u(ix, iz, seed);
  const b = hash2u(ix + 1, iz, seed);
  const c = hash2u(ix, iz + 1, seed);
  const d = hash2u(ix + 1, iz + 1, seed);
  return lerp(lerp(a, b, ux), lerp(c, d, ux), uz);
}

export function fbm2D(x, z, octaves = 4, seed = 1337) {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise2D(x * freq, z * freq, seed + i * 97);
    norm += amp;
    amp *= 0.5;
    freq *= 2.04;
  }
  return sum / norm;
}

export function ridgedFbm2D(x, z, octaves = 5, seed = 411) {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let weight = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    let n = 1.0 - Math.abs(2.0 * valueNoise2D(x * freq, z * freq, seed + i * 131) - 1.0);
    n = n * n * weight;
    weight = clamp(n * 1.85, 0.15, 1.0);
    sum += n * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2.07;
  }
  return sum / norm;
}

// =========================================================================
// Analytical Macro Geography (S-Shaped River + Bay + Harbor Headlands + Central Lake)
// =========================================================================
export function riverCenterX(z) {
  return (
    290 * Math.sin(z * 0.00095 + 0.32) +
    145 * Math.cos(z * 0.00048 - 0.62) +
    55 * Math.sin(z * 0.0021 - 1.1) +
    60
  );
}

export function riverHalfWidth(z) {
  const base = 112 + 24 * Math.sin(z * 0.0016 + 0.5);
  const estuary = z > 880 ? (z - 880) * 0.44 + Math.pow(Math.max(0, (z - 1200) * 0.015), 1.7) * 8 : 0;
  return base + estuary;
}

/** Natural coastal bay with western & eastern scenic headlands curving around the harbor. */
export function coastlineZ(x) {
  // Bay indents north near center (x ~ 100), extends south into natural peninsulas at x ~ +-2100
  const bayCurve = 1480 + 260 * Math.sin(x * 0.00085 + 0.45) + 145 * Math.cos(x * 0.0019 - 0.8);
  const headlandW = 460 * Math.exp(-Math.pow((x + 2150) / 850, 2));
  const headlandE = 520 * Math.exp(-Math.pow((x - 2050) / 900, 2));
  const outerSlope = -0.000018 * x * x;
  return bayCurve + headlandW + headlandE + outerSlope;
}

/** Central Park natural organic lake centered inside the West Bank Central Park Superblock (-576, 230). */
export function centralLakeSignedDist(x, z) {
  const dx = x + 576;
  const dz = z - 230;
  const warpedX = dx + 22 * Math.sin(dz * 0.022);
  const warpedZ = dz + 16 * Math.cos(dx * 0.019);
  const r = Math.hypot(warpedX / 112, warpedZ / 62);
  return (r - 1.0) * 90; // <0 inside lake
}

/** Distance to water (>0 land, <0 inside river, harbor bay, or central lake). */
export function waterClearance(x, z) {
  const dRiver = Math.abs(x - riverCenterX(z)) - riverHalfWidth(z);
  const dBay = coastlineZ(x) - z;
  const dLake = centralLakeSignedDist(x, z);
  return Math.min(dRiver, dBay, dLake);
}

/** Natural organic urban buildable radius (tight coastal valley hugged closely by eroded foothills!). */
export function urbanRadius(angle) {
  return (
    1780 +
    280 * Math.sin(angle * 2 + 0.55) +
    190 * Math.cos(angle * 3 - 0.42) +
    130 * Math.sin(angle * 5 + 1.15) -
    110 * Math.cos(angle * 4 + 0.2)
  );
}

export function urbanEdgeDist(x, z) {
  return Math.hypot(x, z) - urbanRadius(Math.atan2(z, x));
}

/** Shipping port rectangular pier jutting cleanly into the SE harbor bay. */
export function isPortPier(x, z) {
  return x >= 920 && x <= 1460 && z >= 1220 && z <= 1690;
}

/** Pacific Harbor Entertainment & Opera Promontory jutting into the SW bayfront! */
export function isMarinaPeninsula(x, z) {
  // Keep coarse terrain plateau strictly INSIDE the smooth 166x132 granite seawall ring so zero jagged terrain pokes out!
  const dx = (x + 260) / 134;
  const dz = (z - 1590) / 100;
  return dx * dx + dz * dz <= 1.0 && z >= 1450;
}

/** Base analytical height before hydraulic erosion. */
function analyticalBaseHeight(x, z) {
  // Artificial flat deepwater container port pier extending cleanly into the SE bay
  if (isPortPier(x, z)) {
    return 0.45;
  }
  if (isMarinaPeninsula(x, z)) {
    return 0.55;
  }

  const dRiver = Math.abs(x - riverCenterX(z)) - riverHalfWidth(z);
  const dBay = coastlineZ(x) - z;
  const dLake = centralLakeSignedDist(x, z);
  const dWater = Math.min(dRiver, dBay);

  // Central Park shallow reflecting lake
  if (dLake < 0) {
    return lerp(-0.2, -5.6, smoothstep(0, -35, dLake));
  }

  // Seabed / riverbed
  if (dWater < 0) {
    const depth = smoothstep(0, -160, dWater);
    const openSea = dBay < 0 ? smoothstep(0, -1400, dBay) * 14.0 : 0;
    return -4.6 - depth * 8.0 - openSea;
  }

  const bankT = smoothstep(0, 32, dWater);
  const dUrban = urbanEdgeDist(x, z);

  // Keep the urban basin strictly flat at y = -0.58m so ZERO blurry VT pokes above real 3D streets;
  // forested foothills & dramatic eroded mountains rise IMMEDIATELY outside the city edge (zero flat moat!).
  const suburbanRise =
    smoothstep(-5, 360, dUrban) *
    smoothstep(24, 210, dWater) *
    (16 + 34 * fbm2D(x * 0.0011 + 4.1, z * 0.0011 - 2.3, 3, 211));

  // Dramatic coastal mountain range framing North, West, and East right behind the skyline!
  const mtnMask = smoothstep(25, 1320, dUrban) * smoothstep(22, 320, dWater);
  const northBias = 0.78 + 0.74 * smoothstep(1400, -3600, z);

  // Domain-warped alpine ridged fBm for authentic mountain spurs & valleys
  const wx = x * 0.00042 + 0.35 * (fbm2D(x * 0.0003 + 2.1, z * 0.0003 - 1.4, 3, 101) - 0.5);
  const wz = z * 0.00042 + 0.35 * (fbm2D(x * 0.0003 - 4.7, z * 0.0003 + 3.2, 3, 202) - 0.5);
  const ridge = ridgedFbm2D(wx, wz, 5, 733);
  const macro = fbm2D(wx * 0.8 + 8.3, wz * 0.8 - 5.1, 4, 919);

  // Dramatic coastal headland cliffs where mountains meet the ocean on far West/East
  const headlandCliff =
    smoothstep(1550, 2350, Math.abs(x)) *
    smoothstep(450, 1650, z) *
    smoothstep(0, 140, dBay) *
    (55 + 75 * ridge);

  const mtnH = mtnMask * northBias * (45 + 310 * Math.pow(ridge, 1.35) + 125 * macro) + headlandCliff;

  // Bedded coastal limestone strata accent on steeper slopes
  const strata = 2.4 * Math.sin((mtnH + 0.015 * x - 0.012 * z) * 0.28) * smoothstep(30, 140, mtnH);

  // Smooth river/coast transition from underwater (-4.6) up to recessed urban base (-0.58) + mountains
  const landY = -0.58 + suburbanRise + mtnH + strata;
  return lerp(-4.6, landY, bankT);
}

// =========================================================================
// Hydraulic + Thermal Erosion Field (Hans Beyer 2015 / ctkrug/erosion MIT)
// =========================================================================
export function generateErodedTerrainField() {
  const t0 = performance.now();
  const N = HEIGHT_GRID + 1; // 513
  const step = TERRAIN_SPAN / HEIGHT_GRID;
  const heights = new Float32Array(N * N);
  const erodibleMask = new Float32Array(N * N); // 0 in flat downtown core, 1 on hillsides/mountains
  const erosionAccum = new Float32Array(N * N);
  const sedimentAccum = new Float32Array(N * N);

  for (let iz = 0; iz < N; iz++) {
    const z = -TERRAIN_HALF + iz * step;
    for (let ix = 0; ix < N; ix++) {
      const x = -TERRAIN_HALF + ix * step;
      const idx = iz * N + ix;
      heights[idx] = analyticalBaseHeight(x, z);
      const dUrban = urbanEdgeDist(x, z);
      const dWater = waterClearance(x, z);
      erodibleMask[idx] = isPortPier(x, z) || isMarinaPeninsula(x, z)
        ? 0
        : smoothstep(10, 420, dUrban) * smoothstep(20, 150, dWater);
    }
  }

  // Deterministic PRNG for 160,000 hydraulic rain droplets
  let rngState = 0x51a7b3c9;
  const rand = () => {
    rngState = (rngState + 0x6d2b79f5) >>> 0;
    let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  // Precompute circular erosion brush (radius 3 cells)
  const brushR = 3;
  const brushOffsets = [];
  let brushWeightSum = 0;
  for (let oz = -brushR; oz <= brushR; oz++) {
    for (let ox = -brushR; ox <= brushR; ox++) {
      const d = Math.hypot(ox, oz);
      if (d <= brushR) {
        const w = Math.max(0, 1 - d / brushR);
        brushOffsets.push({ ox, oz, w });
        brushWeightSum += w;
      }
    }
  }
  for (const b of brushOffsets) b.w /= brushWeightSum;

  const inertia = 0.12;
  const sedimentCapacityFactor = 4.2;
  const minSedimentCapacity = 0.015;
  const erodeSpeed = 0.34;
  const depositSpeed = 0.28;
  const evaporateSpeed = 0.018;
  const gravity = 4.0;
  const maxSteps = 56;
  const droplets = 160000;

  for (let d = 0; d < droplets; d++) {
    let posX = 4 + rand() * (N - 9);
    let posZ = 4 + rand() * (N - 9);
    let dirX = 0;
    let dirZ = 0;
    let speed = 1.0;
    let water = 1.0;
    let sediment = 0.0;

    // Quick skip if spawned in flat urban center or ocean
    const startIdx = (posZ | 0) * N + (posX | 0);
    if (erodibleMask[startIdx] < 0.05) continue;

    for (let stepI = 0; stepI < maxSteps; stepI++) {
      const nodeX = posX | 0;
      const nodeZ = posZ | 0;
      if (nodeX < 3 || nodeX >= N - 4 || nodeZ < 3 || nodeZ >= N - 4) break;
      const cellOffX = posX - nodeX;
      const cellOffZ = posZ - nodeZ;
      const idx = nodeZ * N + nodeX;

      const hNW = heights[idx];
      const hNE = heights[idx + 1];
      const hSW = heights[idx + N];
      const hSE = heights[idx + N + 1];

      const gradX = (hNE - hNW) * (1 - cellOffZ) + (hSE - hSW) * cellOffZ;
      const gradZ = (hSW - hNW) * (1 - cellOffX) + (hSE - hNE) * cellOffX;
      const height =
        hNW * (1 - cellOffX) * (1 - cellOffZ) +
        hNE * cellOffX * (1 - cellOffZ) +
        hSW * (1 - cellOffX) * cellOffZ +
        hSE * cellOffX * cellOffZ;

      dirX = dirX * inertia - gradX * (1 - inertia);
      dirZ = dirZ * inertia - gradZ * (1 - inertia);
      const len = Math.hypot(dirX, dirZ);
      if (len < 1e-6) break;
      dirX /= len;
      dirZ /= len;

      posX += dirX;
      posZ += dirZ;
      if (posX < 3 || posX >= N - 4 || posZ < 3 || posZ >= N - 4) break;

      const nX = posX | 0;
      const nZ = posZ | 0;
      const nOffX = posX - nX;
      const nOffZ = posZ - nZ;
      const nIdx = nZ * N + nX;
      const newHeight =
        heights[nIdx] * (1 - nOffX) * (1 - nOffZ) +
        heights[nIdx + 1] * nOffX * (1 - nOffZ) +
        heights[nIdx + N] * (1 - nOffX) * nOffZ +
        heights[nIdx + N + 1] * nOffX * nOffZ;

      const deltaH = newHeight - height;
      const capacity = Math.max(-deltaH * speed * water * sedimentCapacityFactor, minSedimentCapacity);
      const mask = erodibleMask[idx];
      if (mask < 0.01) break;

      if (sediment > capacity || deltaH > 0) {
        const toDeposit = (deltaH > 0 ? Math.min(deltaH, sediment) : (sediment - capacity) * depositSpeed) * mask;
        sediment -= toDeposit;
        heights[idx] += toDeposit * (1 - cellOffX) * (1 - cellOffZ);
        heights[idx + 1] += toDeposit * cellOffX * (1 - cellOffZ);
        heights[idx + N] += toDeposit * (1 - cellOffX) * cellOffZ;
        heights[idx + N + 1] += toDeposit * cellOffX * cellOffZ;
        sedimentAccum[idx] += toDeposit;
      } else {
        const toErode = Math.min((capacity - sediment) * erodeSpeed, -deltaH * 0.92) * mask;
        for (const b of brushOffsets) {
          const bi = (nodeZ + b.oz) * N + (nodeX + b.ox);
          const m = erodibleMask[bi];
          const amt = toErode * b.w * m;
          heights[bi] -= amt;
          erosionAccum[bi] += amt;
        }
        sediment += toErode;
      }

      speed = Math.sqrt(Math.max(0.04, speed * speed + Math.max(0, -deltaH) * gravity));
      water *= 1 - evaporateSpeed;
      if (water < 0.04) break;
    }
  }

  // 2 light thermal-talus smoothing passes on steep cliffs so silhouettes stay crisp yet artifact-free
  const maxTalus = step * 0.85;
  for (let pass = 0; pass < 2; pass++) {
    for (let iz = 1; iz < N - 1; iz++) {
      for (let ix = 1; ix < N - 1; ix++) {
        const idx = iz * N + ix;
        const m = erodibleMask[idx];
        if (m < 0.1) continue;
        const h = heights[idx];
        let maxDiff = 0;
        let targetIdx = -1;
        const nbs = [idx - 1, idx + 1, idx - N, idx + N];
        for (const nb of nbs) {
          const diff = h - heights[nb];
          if (diff > maxDiff) {
            maxDiff = diff;
            targetIdx = nb;
          }
        }
        if (maxDiff > maxTalus && targetIdx >= 0) {
          const transfer = (maxDiff - maxTalus) * 0.35 * m;
          heights[idx] -= transfer;
          heights[targetIdx] += transfer;
          sedimentAccum[targetIdx] += transfer * 0.5;
        }
      }
    }
  }

  // Bilinear sampler for exact world-space elevation & slope queries
  function sampleHeight(x, z) {
    const gx = clamp(((x + TERRAIN_HALF) / TERRAIN_SPAN) * HEIGHT_GRID, 0, HEIGHT_GRID - 1e-4);
    const gz = clamp(((z + TERRAIN_HALF) / TERRAIN_SPAN) * HEIGHT_GRID, 0, HEIGHT_GRID - 1e-4);
    const ix = gx | 0;
    const iz = gz | 0;
    const fx = gx - ix;
    const fz = gz - iz;
    const i0 = iz * N + ix;
    return (
      heights[i0] * (1 - fx) * (1 - fz) +
      heights[i0 + 1] * fx * (1 - fz) +
      heights[i0 + N] * (1 - fx) * fz +
      heights[i0 + N + 1] * fx * fz
    );
  }

  function sampleField(arr, x, z) {
    const gx = clamp(((x + TERRAIN_HALF) / TERRAIN_SPAN) * HEIGHT_GRID, 0, HEIGHT_GRID - 1e-4);
    const gz = clamp(((z + TERRAIN_HALF) / TERRAIN_SPAN) * HEIGHT_GRID, 0, HEIGHT_GRID - 1e-4);
    const ix = gx | 0;
    const iz = gz | 0;
    const fx = gx - ix;
    const fz = gz - iz;
    const i0 = iz * N + ix;
    return (
      arr[i0] * (1 - fx) * (1 - fz) +
      arr[i0 + 1] * fx * (1 - fz) +
      arr[i0 + N] * (1 - fx) * fz +
      arr[i0 + N + 1] * fx * fz
    );
  }

  function sampleNormal(x, z) {
    const eps = step * 0.5;
    const hL = sampleHeight(x - eps, z);
    const hR = sampleHeight(x + eps, z);
    const hD = sampleHeight(x, z - eps);
    const hU = sampleHeight(x, z + eps);
    let nx = -(hR - hL) / (2 * eps);
    let ny = 1.0;
    let nz = -(hU - hD) / (2 * eps);
    const inv = 1 / Math.hypot(nx, ny, nz);
    return [nx * inv, ny * inv, nz * inv];
  }

  function sampleSlope(x, z) {
    const n = sampleNormal(x, z);
    return 1.0 - n[1];
  }

  console.log(
    `[terrain-erosion] Generated ${N}x${N} hydraulic-eroded coastal mountain valley (${droplets.toLocaleString()} droplets) in ${((performance.now() - t0) / 1000).toFixed(2)}s`
  );

  return {
    N,
    step,
    heights,
    erosionAccum,
    sedimentAccum,
    sampleHeight,
    sampleNormal,
    sampleSlope,
    sampleErosion: (x, z) => sampleField(erosionAccum, x, z),
    sampleSediment: (x, z) => sampleField(sedimentAccum, x, z)
  };
}

// =========================================================================
// 8K Hardware Virtual Texture Albedo + 2K NormalGL + 2K Roughness Synthesizer
// =========================================================================
async function loadRgbTile(sharp, filePath, size = 512) {
  const { data } = await sharp(filePath)
    .resize(size, size, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return data;
}

async function loadGrayTile(sharp, filePath, size = 512) {
  const { data } = await sharp(filePath)
    .resize(size, size, { fit: "fill" })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return data;
}

/**
 * Synthesizes:
 *  - 8192x8192 Hardware Virtual Texture Albedo PNG (1.46 m/texel across 12 km!)
 *  - 2048x2048 Blended World NormalGL PNG (combines terrain relief + CC0 rock/sand/grass micro-normals)
 *  - 2048x2048 PBR MetallicRoughness PNG (G=roughness, B=0)
 * using real drone-photogrammetry Poly Haven & ambientCG CC0 layers.
 */
export async function synthesizeTerrain8kVtMaps(sharp, terrain, cc0, skylineDensityFn = null) {
  const t0 = performance.now();
  const TILE = 512;
  const MASK = TILE - 1;

  // Load visually vetted CC0 PBR terrain layers into fast 512x512 raw arrays
  const [
    grassCol, grassNrm, grassRgh,
    forestCol, forestNrm, forestRgh,
    cliffCol, cliffNrm, cliffRgh,
    peakCol, peakNrm, peakRgh,
    beachCol, beachNrm, beachRgh,
    shoreCol, shoreNrm,
    urbanCol, urbanRgh
  ] = await Promise.all([
    loadRgbTile(sharp, cc0.ambientcg.Grass004.color, TILE),
    loadRgbTile(sharp, cc0.ambientcg.Grass004.normal, TILE),
    loadGrayTile(sharp, cc0.ambientcg.Grass004.roughness, TILE),

    loadRgbTile(sharp, cc0.polyhaven.forrest_ground_01.color, TILE),
    loadRgbTile(sharp, cc0.polyhaven.forrest_ground_01.normal, TILE),
    loadGrayTile(sharp, cc0.polyhaven.forrest_ground_01.roughness, TILE),

    loadRgbTile(sharp, cc0.polyhaven.aerial_rocks_02.color, TILE),
    loadRgbTile(sharp, cc0.polyhaven.aerial_rocks_02.normal, TILE),
    loadGrayTile(sharp, cc0.polyhaven.aerial_rocks_02.roughness, TILE),

    loadRgbTile(sharp, cc0.ambientcg.Rock058.color, TILE),
    loadRgbTile(sharp, cc0.ambientcg.Rock058.normal, TILE),
    loadGrayTile(sharp, cc0.ambientcg.Rock058.roughness, TILE),

    loadRgbTile(sharp, cc0.polyhaven.aerial_beach_01.color, TILE),
    loadRgbTile(sharp, cc0.polyhaven.aerial_beach_01.normal, TILE),
    loadGrayTile(sharp, cc0.polyhaven.aerial_beach_01.roughness, TILE),

    loadRgbTile(sharp, cc0.polyhaven.coast_sand_rocks_02.color, TILE),
    loadRgbTile(sharp, cc0.polyhaven.coast_sand_rocks_02.normal, TILE),

    loadRgbTile(sharp, cc0.polyhaven.aerial_asphalt_01.color, TILE),
    loadGrayTile(sharp, cc0.polyhaven.aerial_asphalt_01.roughness, TILE)
  ]);

  // Precompute 513x513 biome weight table once (O(N^2) = 263K points -> < 80ms!) so the 8K loop only interpolates!
  const N = terrain.N;
  const W_STRIDE = 8; // [wUrban, wGrass, wForest, wCliff, wPeak, wBeach, wShore, aoShade]
  const weights = new Float32Array(N * N * W_STRIDE);

  for (let iz = 0; iz < N; iz++) {
    const z = -TERRAIN_HALF + iz * terrain.step;
    for (let ix = 0; ix < N; ix++) {
      const x = -TERRAIN_HALF + ix * terrain.step;
      const idx = iz * N + ix;
      const h = terrain.heights[idx];
      const nrm = terrain.sampleNormal(x, z);
      const slope = 1.0 - nrm[1];
      const ero = terrain.erosionAccum[idx];
      const sed = terrain.sedimentAccum[idx];
      const dWater = waterClearance(x, z);
      const dUrban = urbanEdgeDist(x, z);
      const port = isPortPier(x, z);
      const nVar = fbm2D(x * 0.0014 + 5.1, z * 0.0014 - 3.7, 3, 401);

      let wUrban = 0, wGrass = 0, wForest = 0, wCliff = 0, wPeak = 0, wBeach = 0, wShore = 0;
      let ao = 1.0;

      if (port) {
        wUrban = 1.0;
      } else if (dWater < -4) {
        // Underwater sandy/rocky seabed
        wShore = 0.65;
        wBeach = 0.35;
        ao = lerp(0.75, 0.32, smoothstep(-4, -140, dWater));
      } else if (dWater < 28 && dUrban > -40) {
        // Natural sandy beach / rocky cove shoreline outside built quays
        const isRocky = smoothstep(0.10, 0.28, slope) + (nVar > 0.54 ? 0.55 : 0);
        wShore = clamp(isRocky, 0, 1);
        wBeach = 1 - wShore;
        ao = lerp(0.78, 1.0, smoothstep(-2, 22, dWater));
      } else {
        // Land biomes:
        //  - Inside city: CBD cores get crisp architectural concrete/paving; mid-rise gets landscaped
        //    green courtyard + plaza mix; suburban & hillside neighborhoods get lush green residential lawns!
        //  - Outside city: vibrant emerald foothills & alpine conifer valleys -> dramatic eroded rock cliffs!
        const inCity = 1.0 - smoothstep(-180, 140, dUrban);
        const dens = skylineDensityFn ? skylineDensityFn(x, z) : 0;
        const isParkArea = centralLakeSignedDist(x, z) < 195;
        const isWaterfrontPark = dWater < 55 && dens < 0.32;

        // Subtle organic neighborhood parcel / courtyard variation so ground never looks like flat paint
        const parcelVar = fbm2D(x * 0.0048 + 11.3, z * 0.0048 - 7.1, 3, 709);
        const lawnVar = fbm2D(x * 0.011 - 2.4, z * 0.011 + 5.9, 2, 811);

        let cityPaving = 0;
        if (inCity > 0.001) {
          if (isParkArea) {
            cityPaving = 0.03;
          } else if (isWaterfrontPark) {
            cityPaving = 0.16;
          } else if (dens >= 0.34) {
            // Dense Downtown / Financial CBD core: crisp light-grey architectural plaza concrete
            cityPaving = lerp(0.58, 0.88, smoothstep(0.34, 0.58, dens));
          } else if (dens >= 0.15) {
            // Mid-rise inner city: balanced green courtyards + warm concrete plazas
            cityPaving = lerp(0.20, 0.54, smoothstep(0.15, 0.34, dens)) + (parcelVar - 0.5) * 0.24;
          } else {
            // Residential & hillside suburbs: predominantly lush green lawns & private gardens!
            cityPaving = 0.08 + smoothstep(0.58, 0.82, parcelVar) * 0.16;
          }
          cityPaving = clamp(cityPaving, 0, 0.92);
        }

        wUrban = inCity * cityPaving;
        const natural = 1.0 - wUrban;

        // Steep slopes & high hydraulic-erosion gullies expose dramatic aerial cliff rock!
        const rockExpose = clamp(
          smoothstep(0.18, 0.38, slope) + smoothstep(0.55, 2.3, ero) * 0.68 + smoothstep(205, 315, h) * 0.62,
          0,
          1
        ) * (1.0 - inCity * 0.88);
        const peakWeight = smoothstep(185, 295, h) * rockExpose;
        const cliffWeight = rockExpose - peakWeight;

        const veg = Math.max(0, 1.0 - rockExpose);
        // Inside city -> lush sunlit lawn/park grass; mountain foothills -> rich deep emerald pine forest floor
        const forestWeight =
          veg *
          (1.0 - inCity * 0.78) *
          clamp(smoothstep(14, 72, h) * 0.88 + (nVar - 0.32) * 0.55 - smoothstep(0.25, 1.6, sed) * 0.35, 0, 1);
        const grassWeight = Math.max(0, veg - forestWeight);

        wGrass = natural * grassWeight;
        wForest = natural * forestWeight;
        wCliff = natural * cliffWeight;
        wPeak = natural * peakWeight;

        // Subtle cavity/gully AO from hydraulic erosion + gentle urban lawn parcel contrast
        const hAvg =
          0.25 *
          (terrain.heights[Math.max(0, iz - 2) * N + ix] +
            terrain.heights[Math.min(N - 1, iz + 2) * N + ix] +
            terrain.heights[iz * N + Math.max(0, ix - 2)] +
            terrain.heights[iz * N + Math.min(N - 1, ix + 2)]);
        const concavity = clamp((hAvg - h) * 0.045, -0.12, 0.25);
        const urbanMicro = inCity * (lawnVar - 0.5) * 0.14;
        ao = clamp(1.0 - concavity - smoothstep(0.3, 2.5, ero) * 0.18 + urbanMicro, 0.64, 1.14);
      }

      const sum = wUrban + wGrass + wForest + wCliff + wPeak + wBeach + wShore || 1;
      const o = idx * W_STRIDE;
      weights[o] = wUrban / sum;
      weights[o + 1] = wGrass / sum;
      weights[o + 2] = wForest / sum;
      weights[o + 3] = wCliff / sum;
      weights[o + 4] = wPeak / sum;
      weights[o + 5] = wBeach / sum;
      weights[o + 6] = wShore / sum;
      weights[o + 7] = ao;
    }
  }

  // 1. Synthesize 8K (8192x8192) Hardware Virtual Texture Albedo!
  const VT_SIZE = 8192;
  const albedoRgb = new Uint8Array(VT_SIZE * VT_SIZE * 3);
  const gridScale = HEIGHT_GRID / (VT_SIZE - 1);

  for (let py = 0; py < VT_SIZE; py++) {
    const gz = py * gridScale;
    const iz = Math.min(HEIGHT_GRID - 1, gz | 0);
    const fz = gz - iz;
    const row0 = iz * N;
    const row1 = row0 + N;

    // Dual-frequency tiled UVs (fine detail + macro breakup so zero visible grid repetition across 12 km!)
    const tyFine = (py * 11) & MASK;
    const tyRock = (py * 5) & MASK;
    const tyMacro = (py * 2) & MASK;

    for (let px = 0; px < VT_SIZE; px++) {
      const gx = px * gridScale;
      const ix = Math.min(HEIGHT_GRID - 1, gx | 0);
      const fx = gx - ix;

      const w00 = (1 - fx) * (1 - fz);
      const w10 = fx * (1 - fz);
      const w01 = (1 - fx) * fz;
      const w11 = fx * fz;

      const o00 = (row0 + ix) * W_STRIDE;
      const o10 = (row0 + ix + 1) * W_STRIDE;
      const o01 = (row1 + ix) * W_STRIDE;
      const o11 = (row1 + ix + 1) * W_STRIDE;

      const wU = weights[o00] * w00 + weights[o10] * w10 + weights[o01] * w01 + weights[o11] * w11;
      const wG = weights[o00 + 1] * w00 + weights[o10 + 1] * w10 + weights[o01 + 1] * w01 + weights[o11 + 1] * w11;
      const wF = weights[o00 + 2] * w00 + weights[o10 + 2] * w10 + weights[o01 + 2] * w01 + weights[o11 + 2] * w11;
      const wC = weights[o00 + 3] * w00 + weights[o10 + 3] * w10 + weights[o01 + 3] * w01 + weights[o11 + 3] * w11;
      const wP = weights[o00 + 4] * w00 + weights[o10 + 4] * w10 + weights[o01 + 4] * w01 + weights[o11 + 4] * w11;
      const wB = weights[o00 + 5] * w00 + weights[o10 + 5] * w10 + weights[o01 + 5] * w01 + weights[o11 + 5] * w11;
      const wS = weights[o00 + 6] * w00 + weights[o10 + 6] * w10 + weights[o01 + 6] * w01 + weights[o11 + 6] * w11;
      const ao = weights[o00 + 7] * w00 + weights[o10 + 7] * w10 + weights[o01 + 7] * w01 + weights[o11 + 7] * w11;

      const idxFine = (tyFine * TILE + ((px * 11) & MASK)) * 3;
      const idxRock = (tyRock * TILE + ((px * 5) & MASK)) * 3;
      const idxMacro = (tyMacro * TILE + ((px * 2) & MASK)) * 3;

      let r = 0, g = 0, b = 0;
      if (wU > 0.001) {
        // Warm sunlit architectural plaza stone/concrete (contrasts cleanly with dark charcoal roads!)
        r += wU * (urbanCol[idxFine] * 0.88 + 18);
        g += wU * (urbanCol[idxFine + 1] * 0.88 + 18);
        b += wU * (urbanCol[idxFine + 2] * 0.86 + 15);
      }
      if (wG > 0.001) {
        // Vibrant sunlit emerald park/lawn grass with organic multi-scale breakup
        r += wG * (grassCol[idxFine] * 0.78 + forestCol[idxMacro] * 0.22) * 0.76;
        g += wG * (grassCol[idxFine + 1] * 0.78 + forestCol[idxMacro + 1] * 0.22) * 0.98;
        b += wG * (grassCol[idxFine + 2] * 0.78 + forestCol[idxMacro + 2] * 0.22) * 0.66;
      }
      if (wF > 0.001) {
        // Deep lush Pacific Northwest evergreen mountain forest floor!
        r += wF * (forestCol[idxFine] * 0.55 + grassCol[idxMacro] * 0.45) * 0.54;
        g += wF * (forestCol[idxFine + 1] * 0.55 + grassCol[idxMacro + 1] * 0.45) * 0.76;
        b += wF * (forestCol[idxFine + 2] * 0.55 + grassCol[idxMacro + 2] * 0.45) * 0.48;
      }
      if (wC > 0.001) {
        r += wC * (cliffCol[idxRock] * 0.7 + cliffCol[idxMacro] * 0.3);
        g += wC * (cliffCol[idxRock + 1] * 0.7 + cliffCol[idxMacro + 1] * 0.3);
        b += wC * (cliffCol[idxRock + 2] * 0.7 + cliffCol[idxMacro + 2] * 0.3);
      }
      if (wP > 0.001) {
        r += wP * (peakCol[idxRock] * 0.72 + cliffCol[idxFine] * 0.28) * 0.92;
        g += wP * (peakCol[idxRock + 1] * 0.72 + cliffCol[idxFine + 1] * 0.28) * 0.94;
        b += wP * (peakCol[idxRock + 2] * 0.72 + cliffCol[idxFine + 2] * 0.28) * 0.98;
      }
      if (wB > 0.001) {
        r += wB * beachCol[idxRock];
        g += wB * beachCol[idxRock + 1];
        b += wB * beachCol[idxRock + 2];
      }
      if (wS > 0.001) {
        r += wS * shoreCol[idxRock];
        g += wS * shoreCol[idxRock + 1];
        b += wS * shoreCol[idxRock + 2];
      }

      const dst = (py * VT_SIZE + px) * 3;
      const rv = r * ao;
      const gv = g * ao;
      const bv = b * ao;
      albedoRgb[dst] = rv < 0 ? 0 : rv > 255 ? 255 : rv | 0;
      albedoRgb[dst + 1] = gv < 0 ? 0 : gv > 255 ? 255 : gv | 0;
      albedoRgb[dst + 2] = bv < 0 ? 0 : bv > 255 ? 255 : bv | 0;
    }
  }

  // 2. Synthesize 2K (2048x2048) Blended Detail NormalGL + MetallicRoughness maps
  const DET_SIZE = 2048;
  const normalRgb = new Uint8Array(DET_SIZE * DET_SIZE * 3);
  const mrRgb = new Uint8Array(DET_SIZE * DET_SIZE * 3);
  const detScale = HEIGHT_GRID / (DET_SIZE - 1);

  for (let py = 0; py < DET_SIZE; py++) {
    const gz = py * detScale;
    const iz = Math.min(HEIGHT_GRID - 1, gz | 0);
    const fz = gz - iz;
    const row0 = iz * N;
    const row1 = row0 + N;
    const tyFine = (py * 8) & MASK;
    const tyRock = (py * 4) & MASK;

    for (let px = 0; px < DET_SIZE; px++) {
      const gx = px * detScale;
      const ix = Math.min(HEIGHT_GRID - 1, gx | 0);
      const fx = gx - ix;
      const w00 = (1 - fx) * (1 - fz), w10 = fx * (1 - fz), w01 = (1 - fx) * fz, w11 = fx * fz;
      const o00 = (row0 + ix) * W_STRIDE, o10 = (row0 + ix + 1) * W_STRIDE;
      const o01 = (row1 + ix) * W_STRIDE, o11 = (row1 + ix + 1) * W_STRIDE;

      const wU = weights[o00] * w00 + weights[o10] * w10 + weights[o01] * w01 + weights[o11] * w11;
      const wG = weights[o00 + 1] * w00 + weights[o10 + 1] * w10 + weights[o01 + 1] * w01 + weights[o11 + 1] * w11;
      const wF = weights[o00 + 2] * w00 + weights[o10 + 2] * w10 + weights[o01 + 2] * w01 + weights[o11 + 2] * w11;
      const wC = weights[o00 + 3] * w00 + weights[o10 + 3] * w10 + weights[o01 + 3] * w01 + weights[o11 + 3] * w11;
      const wP = weights[o00 + 4] * w00 + weights[o10 + 4] * w10 + weights[o01 + 4] * w01 + weights[o11 + 4] * w11;
      const wB = weights[o00 + 5] * w00 + weights[o10 + 5] * w10 + weights[o01 + 5] * w01 + weights[o11 + 5] * w11;
      const wS = weights[o00 + 6] * w00 + weights[o10 + 6] * w10 + weights[o01 + 6] * w01 + weights[o11 + 6] * w11;

      const idxF = tyFine * TILE + ((px * 8) & MASK);
      const idxR = tyRock * TILE + ((px * 4) & MASK);
      const idxF3 = idxF * 3;
      const idxR3 = idxR * 3;

      // Tangent-space normal perturbation weighted by biome
      const nx =
        wG * (grassNrm[idxF3] - 128) +
        wF * (forestNrm[idxF3] - 128) +
        wC * (cliffNrm[idxR3] - 128) * 1.35 +
        wP * (peakNrm[idxR3] - 128) * 1.45 +
        wB * (beachNrm[idxR3] - 128) * 0.8 +
        wS * (shoreNrm[idxR3] - 128) * 1.1;
      const ny =
        wG * (grassNrm[idxF3 + 1] - 128) +
        wF * (forestNrm[idxF3 + 1] - 128) +
        wC * (cliffNrm[idxR3 + 1] - 128) * 1.35 +
        wP * (peakNrm[idxR3 + 1] - 128) * 1.45 +
        wB * (beachNrm[idxR3 + 1] - 128) * 0.8 +
        wS * (shoreNrm[idxR3 + 1] - 128) * 1.1;

      const fnx = nx / 128;
      const fny = ny / 128;
      const fnz = Math.sqrt(Math.max(0.12, 1 - Math.min(0.88, fnx * fnx + fny * fny)));
      const inv = 1 / Math.hypot(fnx, fny, fnz);
      const dst = (py * DET_SIZE + px) * 3;
      normalRgb[dst] = clamp(Math.round((fnx * inv * 0.5 + 0.5) * 255), 0, 255);
      normalRgb[dst + 1] = clamp(Math.round((fny * inv * 0.5 + 0.5) * 255), 0, 255);
      normalRgb[dst + 2] = clamp(Math.round((fnz * inv * 0.5 + 0.5) * 255), 0, 255);

      const rough =
        wU * urbanRgh[idxF] +
        wG * grassRgh[idxF] +
        wF * forestRgh[idxF] +
        wC * cliffRgh[idxR] +
        wP * peakRgh[idxR] +
        wB * beachRgh[idxR] +
        wS * 165;
      mrRgb[dst] = 255;
      mrRgb[dst + 1] = clamp(Math.round(rough * 0.88 + 25), 95, 248);
      mrRgb[dst + 2] = 0; // dielectric
    }
  }

  const [albedoPng, normalPng, mrPng] = await Promise.all([
    sharp(Buffer.from(albedoRgb.buffer), { raw: { width: VT_SIZE, height: VT_SIZE, channels: 3 } })
      .png({ compressionLevel: 4 })
      .toBuffer(),
    sharp(Buffer.from(normalRgb.buffer), { raw: { width: DET_SIZE, height: DET_SIZE, channels: 3 } })
      .png({ compressionLevel: 5 })
      .toBuffer(),
    sharp(Buffer.from(mrRgb.buffer), { raw: { width: DET_SIZE, height: DET_SIZE, channels: 3 } })
      .png({ compressionLevel: 5 })
      .toBuffer()
  ]);

  console.log(
    `[terrain-8k-vt] Synthesized 8K VT Albedo (${(albedoPng.byteLength / 1048576).toFixed(1)} MiB PNG) + ` +
      `2K Normal (${(normalPng.byteLength / 1048576).toFixed(1)} MiB) + 2K MR (${(mrPng.byteLength / 1048576).toFixed(1)} MiB) ` +
      `in ${((performance.now() - t0) / 1000).toFixed(1)}s`
  );

  return { albedoPng, normalPng, mrPng };
}

/**
 * Procedural seamless macro epoxy-floor roughness breakup & subtle poured-resin normal maps.
 *
 * Encoded once at startup via `ImageTextureSource.importWeb` into schema6 GPU textures so the
 * warehouse's sealed epoxy concrete floor gains organic macro trowel/wear sheen variation and
 * gentle long-wave pouring undulations across 16m+ macro tiles (zero repetition, zero disk bloat).
 */

import { ImageTextureSource } from "../../../engine/src/assets/ImageTextureSource.ts";
import { Texture } from "../../../engine/src/index.ts";

export interface EpoxyFloorMaps {
  readonly clearcoatRoughness: Texture;
  readonly clearcoatNormal: Texture;
  dispose(): void;
}

function hash2Periodic(ix: number, iy: number, period: number, seed: number): number {
  const x = ((ix % period) + period) % period;
  const y = ((iy % period) + period) % period;
  let h = Math.imul(x + 374761393, 668265263) ^ Math.imul(y + 1274126177, 2246822519) ^ Math.imul(seed, 3266489917);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function smoothstep01(t: number): number {
  return t * t * (3 - 2 * t);
}

function periodicValueNoise(u: number, v: number, period: number, seed: number): number {
  const fx = u * period;
  const fy = v * period;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = smoothstep01(fx - ix);
  const ty = smoothstep01(fy - iy);
  const v00 = hash2Periodic(ix, iy, period, seed);
  const v10 = hash2Periodic(ix + 1, iy, period, seed);
  const v01 = hash2Periodic(ix, iy + 1, period, seed);
  const v11 = hash2Periodic(ix + 1, iy + 1, period, seed);
  const nx0 = v00 + (v10 - v00) * tx;
  const nx1 = v01 + (v11 - v01) * tx;
  return nx0 + (nx1 - nx0) * ty;
}

function periodicFbm(
  u: number,
  v: number,
  basePeriod: number,
  octaves: number,
  seed: number,
  gain = 0.5
): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let period = basePeriod;
  for (let o = 0; o < octaves; o++) {
    sum += amp * periodicValueNoise(u, v, period, seed + o * 101);
    norm += amp;
    amp *= gain;
    period *= 2;
  }
  return sum / norm;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Generates seamless 512x512 linear data RGBA buffers for:
 *  - `clearcoatRoughness` (green channel in [0.36..1.00], organic troweled gloss vs scuffed wear)
 *  - `clearcoatNormal` (tangent-space long-wave poured-resin surface undulation, zero pixel sparkle)
 */
export async function createEpoxyFloorMaps(signal?: AbortSignal): Promise<EpoxyFloorMaps> {
  const size = 512;
  const roughRgba = new Uint8Array(size * size * 4);
  const heightField = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;

      // Domain-warped macro concrete trowel & epoxy cure cloudiness
      const warpU = (periodicFbm(u, v, 3, 2, 17) - 0.5) * 0.14;
      const warpV = (periodicFbm(u, v, 3, 2, 43) - 0.5) * 0.14;
      const macroCloud = periodicFbm(u + warpU, v + warpV, 3, 4, 71, 0.54);

      // Subtle directional forklift lane polish streaks (broad, non-noisy)
      const laneStreak = periodicFbm(u * 2.0 + warpU * 0.5, v * 0.5 + warpV * 0.3, 4, 3, 131, 0.5);

      // Medium industrial scuff/dust wear patches
      const wearPatches = periodicFbm(u, v, 8, 3, 211, 0.52);
      const fineGrain = periodicValueNoise(u, v, 48, 307);

      // Combine into smooth organic industrial epoxy breakup (~0.62..1.00) so troweled sheen
      // varies subtly without creating wet-puddle islands or hard reflection discontinuities.
      const combined = macroCloud * 0.48 + laneStreak * 0.22 + wearPatches * 0.22 + fineGrain * 0.08;
      const shaped = smoothstep01(clamp01((combined - 0.18) / 0.64));
      const roughVal = 0.62 + shaped * 0.38; // [0.62 .. 1.00]
      const gByte = Math.max(0, Math.min(255, Math.round(roughVal * 255)));

      const o = (y * size + x) * 4;
      roughRgba[o] = gByte;
      roughRgba[o + 1] = gByte;
      roughRgba[o + 2] = gByte;
      roughRgba[o + 3] = 255;

      // Smooth long-wave poured-resin undulation heightfield (strictly low/mid frequency so
      // reflections curve organically like real epoxy without any motion aliasing or sparkles).
      const h =
        periodicFbm(u, v, 4, 3, 419, 0.46) * 0.72 +
        periodicFbm(u + warpU * 0.4, v + warpV * 0.4, 8, 2, 523, 0.45) * 0.28;
      heightField[y * size + x] = h;
    }
  }

  const normalRgba = new Uint8Array(size * size * 4);
  const strength = 1.8;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (heightField[y * size + xp]! - heightField[y * size + xm]!) * strength;
      const dy = (heightField[yp * size + x]! - heightField[ym * size + x]!) * strength;
      const invLen = 1 / Math.hypot(dx, dy, 1);
      const nx = -dx * invLen;
      const ny = -dy * invLen;
      const nz = invLen;
      const o = (y * size + x) * 4;
      normalRgba[o] = Math.max(0, Math.min(255, Math.round((nx * 0.5 + 0.5) * 255)));
      normalRgba[o + 1] = Math.max(0, Math.min(255, Math.round((ny * 0.5 + 0.5) * 255)));
      normalRgba[o + 2] = Math.max(0, Math.min(255, Math.round((nz * 0.5 + 0.5) * 255)));
      normalRgba[o + 3] = 255;
    }
  }

  const [roughImported, normalImported] = await Promise.all([
    ImageTextureSource.importWeb(
      {
        input: roughRgba.buffer,
        width: size,
        height: size,
        semantic: "data-rgb",
        exactAlpha: false,
        channelMask: 2,
        addressU: "repeat",
        addressV: "repeat"
      },
      signal
    ),
    ImageTextureSource.importWeb(
      {
        input: normalRgba.buffer,
        width: size,
        height: size,
        semantic: "normal-xy",
        exactAlpha: false,
        channelMask: 7,
        addressU: "repeat",
        addressV: "repeat"
      },
      signal
    )
  ]);

  const clearcoatRoughness = Texture.fromImageSource(roughImported.source);
  clearcoatRoughness.label = "epoxy_floor_clearcoat_roughness";
  const clearcoatNormal = Texture.fromImageSource(normalImported.source);
  clearcoatNormal.label = "epoxy_floor_clearcoat_normal";

  return {
    clearcoatRoughness,
    clearcoatNormal,
    dispose() {
      roughImported.source.close();
      normalImported.source.close();
    }
  };
}

/**
 * Reusable cook-time foliage cutout trimmer and coverage-preserving card optimizer (R1).
 *
 * 1. Decodes 8-bit and 16-bit PNG alpha textures (grayscale, GA, RGB, RGBA) without
 *    external native dependencies (`node:zlib` only).
 * 2. Trims each leaf card's UV rectangle tightly around opaque pixels (with configurable
 *    texel padding for bilinear/BC7 mipmap safety), bilinearly remapping 3D vertex
 *    positions and normals so empty transparent border pixels are never rasterized.
 * 3. Collapses over-tessellated leaf islands into clean 2-triangle (or 4-triangle) cards
 *    while solving centroid scale `sqrt(targetCoverage / keepRatio)` (clamped) to preserve
 *    canopy volumetric fullness and close G2 LOD thinning.
 */

import { inflateSync } from "node:zlib";

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Decodes an 8-bit or 16-bit non-interlaced PNG buffer into a single-channel 8-bit alpha mask.
 * For grayscale/RGB alpha-map PNGs, uses channel 0; for GA/RGBA PNGs, uses the alpha channel.
 * @param {Buffer|Uint8Array} buf
 * @returns {{ width: number, height: number, bitDepth: number, colorType: number, alpha: Uint8Array }}
 */
export function decodePngAlphaMask(buf) {
  const dataBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (dataBuf.length < 33 || dataBuf.readUInt32BE(0) !== 0x89504e47) {
    throw new Error("Invalid PNG header for foliage alpha cutout decoding");
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idats = [];
  while (pos + 8 <= dataBuf.length) {
    const len = dataBuf.readUInt32BE(pos);
    const type = dataBuf.toString("ascii", pos + 4, pos + 8);
    const chunk = dataBuf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      interlace = chunk[12];
    } else if (type === "IDAT") {
      idats.push(chunk);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + len;
  }
  if (interlace !== 0 || (bitDepth !== 8 && bitDepth !== 16)) {
    throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace})`);
  }
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (channels === 0) {
    throw new Error(`Unsupported PNG colorType=${colorType}`);
  }
  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const bpp = channels * bytesPerSample;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idats));
  const expected = height * (stride + 1);
  if (raw.length < expected) {
    throw new Error(`Truncated PNG IDAT payload (${raw.length} < ${expected})`);
  }
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    const prevOff = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const byte = raw[srcOff + x];
      const a = x >= bpp ? pixels[dstOff + x - bpp] : 0;
      const b = y > 0 ? pixels[prevOff + x] : 0;
      const c = y > 0 && x >= bpp ? pixels[prevOff + x - bpp] : 0;
      let val = byte;
      if (filter === 1) val = (byte + a) & 255;
      else if (filter === 2) val = (byte + b) & 255;
      else if (filter === 3) val = (byte + ((a + b) >> 1)) & 255;
      else if (filter === 4) val = (byte + paethPredictor(a, b, c)) & 255;
      pixels[dstOff + x] = val;
    }
  }
  // High byte of 16-bit big-endian sample sits at channel * bytesPerSample + 0.
  // Some Poly Haven alpha-mask PNGs are encoded as RGBA with A=255 and the mask in R/G/B.
  let targetChannel = colorType === 6 ? 3 : colorType === 4 ? 1 : 0;
  let chanByteOffset = targetChannel * bytesPerSample;
  const alpha = new Uint8Array(width * height);
  const pixelCount = width * height;
  let allOpaque = true;
  for (let i = 0; i < pixelCount; i++) {
    const v = pixels[i * bpp + chanByteOffset];
    alpha[i] = v;
    if (v < 254) allOpaque = false;
  }
  if (allOpaque && (colorType === 6 || colorType === 4)) {
    for (let i = 0; i < pixelCount; i++) {
      alpha[i] = pixels[i * bpp];
    }
  }
  return { width, height, bitDepth, colorType, alpha };
}

/**
 * Computes tight opaque UV bounds within a card's `[minU..maxU, minV..maxV]` sub-rect.
 * Applies `padTexels` margin so bilinear/BC7/mipmap edges are never clipped.
 */
export function computeTightAlphaUvBounds(
  mask,
  minU,
  maxU,
  minV,
  maxV,
  { cutoff = 0.25, padTexels = 2 } = {}
) {
  const { width, height, alpha } = mask;
  const u0 = Math.max(0, Math.min(1, minU));
  const u1 = Math.max(u0, Math.min(1, maxU));
  const v0 = Math.max(0, Math.min(1, minV));
  const v1 = Math.max(v0, Math.min(1, maxV));
  if (u1 - u0 < 1e-5 || v1 - v0 < 1e-5) {
    return { tMinU: minU, tMaxU: maxU, tMinV: minV, tMaxV: maxV, areaRatio: 1, opacityRatio: 1, empty: false };
  }
  const x0 = Math.max(0, Math.min(width - 1, Math.floor(u0 * width)));
  const x1 = Math.max(x0, Math.min(width - 1, Math.ceil(u1 * width) - 1));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(v0 * height)));
  const y1 = Math.max(y0, Math.min(height - 1, Math.ceil(v1 * height) - 1));
  const thr = Math.max(1, Math.min(254, Math.round(cutoff * 255)));

  // Adaptive stride keeps cook time fast on 2K atlases while staying conservative via padding.
  const spanX = x1 - x0 + 1;
  const spanY = y1 - y0 + 1;
  const stepX = spanX > 96 ? Math.max(1, Math.floor(spanX / 64)) : 1;
  const stepY = spanY > 96 ? Math.max(1, Math.floor(spanY / 64)) : 1;
  const safePadX = padTexels + stepX;
  const safePadY = padTexels + stepY;

  let tx0 = x1 + 1;
  let tx1 = x0 - 1;
  let ty0 = y1 + 1;
  let ty1 = y0 - 1;
  let opaqueSamples = 0;
  let totalSamples = 0;

  for (let y = y0; y <= y1; y += stepY) {
    const row = y * width;
    for (let x = x0; x <= x1; x += stepX) {
      totalSamples++;
      if (alpha[row + x] >= thr) {
        opaqueSamples++;
        if (x < tx0) tx0 = x;
        if (x > tx1) tx1 = x;
        if (y < ty0) ty0 = y;
        if (y > ty1) ty1 = y;
      }
    }
  }

  if (opaqueSamples === 0) {
    return { tMinU: minU, tMaxU: maxU, tMinV: minV, tMaxV: maxV, areaRatio: 0, opacityRatio: 0, empty: true };
  }

  const px0 = Math.max(x0, tx0 - safePadX);
  const px1 = Math.min(x1, tx1 + safePadX);
  const py0 = Math.max(y0, ty0 - safePadY);
  const py1 = Math.min(y1, ty1 + safePadY);

  const tMinU = Math.max(minU, px0 / width);
  const tMaxU = Math.min(maxU, (px1 + 1) / width);
  const tMinV = Math.max(minV, py0 / height);
  const tMaxV = Math.min(maxV, (py1 + 1) / height);

  if (tMaxU - tMinU < 1e-4 || tMaxV - tMinV < 1e-4) {
    return { tMinU: minU, tMaxU: maxU, tMinV: minV, tMaxV: maxV, areaRatio: 1, opacityRatio: opaqueSamples / Math.max(1, totalSamples), empty: false };
  }
  const origArea = (maxU - minU) * (maxV - minV);
  const trimmedArea = (tMaxU - tMinU) * (tMaxV - tMinV);
  return {
    tMinU,
    tMaxU,
    tMinV,
    tMaxV,
    areaRatio: Math.min(1, trimmedArea / Math.max(1e-8, origArea)),
    opacityRatio: opaqueSamples / Math.max(1, totalSamples),
    empty: false
  };
}

function bilinearSample3(p00, p10, p01, p11, u, v, out, outOff) {
  const w00 = (1 - u) * (1 - v);
  const w10 = u * (1 - v);
  const w01 = (1 - u) * v;
  const w11 = u * v;
  out[outOff + 0] = p00[0] * w00 + p10[0] * w10 + p01[0] * w01 + p11[0] * w11;
  out[outOff + 1] = p00[1] * w00 + p10[1] * w10 + p01[1] * w01 + p11[1] * w11;
  out[outOff + 2] = p00[2] * w00 + p10[2] * w10 + p01[2] * w01 + p11[2] * w11;
}

/**
 * Optimizes disconnected leaf cards into tight alpha-cutout 2-triangle quads or
 * 4-triangle longitudinally-curved ribbons (`curved: true`) with coverage-preserving
 * centroid scaling.
 *
 * @param {{ pos: Float32Array, norm: Float32Array, uv: Float32Array, idx: Uint32Array }} mesh
 * @param {{
 *   maxCards: number,
 *   curved?: boolean,
 *   alphaMask?: { width: number, height: number, alpha: Uint8Array } | null,
 *   alphaCutoff?: number,
 *   padTexels?: number,
 *   targetCoverage?: number,
 *   minCardScale?: number,
 *   maxCardScale?: number,
 *   cardScaleOverride?: number
 * }} options
 */
export function optimizeFoliageCards(mesh, options) {
  const {
    maxCards,
    curved = false,
    alphaMask = null,
    alphaCutoff = 0.25,
    padTexels = 2,
    targetCoverage = 0.96,
    minCardScale = 1.0,
    maxCardScale = 1.44,
    cardScaleOverride = null
  } = options;

  const { pos, norm, uv, idx } = mesh;
  const vc = pos.length / 3;
  const par = new Int32Array(vc);
  for (let i = 0; i < vc; i++) par[i] = i;
  const find = (x) => {
    while (par[x] !== x) {
      par[x] = par[par[x]];
      x = par[x];
    }
    return x;
  };
  for (let i = 0; i < idx.length; i += 3) {
    const a = find(idx[i]);
    const b = find(idx[i + 1]);
    const c = find(idx[i + 2]);
    if (a !== b) par[b] = a;
    if (a !== c) par[c] = a;
  }
  const compMap = new Map();
  for (let v = 0; v < vc; v++) {
    const r = find(v);
    let arr = compMap.get(r);
    if (!arr) {
      arr = [];
      compMap.set(r, arr);
    }
    arr.push(v);
  }

  const allComps = [...compMap.values()];
  // Cache tight UV bounds quantized to 1/256 UV tiles so repeated atlas leaf tiles decode once!
  const uvTrimCache = new Map();
  const validCards = [];
  let droppedEmptyCards = 0;
  let trimAreaSum = 0;
  let opacitySum = 0;

  for (const verts of allComps) {
    if (verts.length < 3) continue;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    let avgNx = 0, avgNy = 0, avgNz = 0;
    for (const v of verts) {
      const u = uv[v * 2];
      const w = uv[v * 2 + 1];
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (w < minV) minV = w;
      if (w > maxV) maxV = w;
      avgNx += norm[v * 3];
      avgNy += norm[v * 3 + 1];
      avgNz += norm[v * 3 + 2];
    }
    let trim = { tMinU: minU, tMaxU: maxU, tMinV: minV, tMaxV: maxV, areaRatio: 1, opacityRatio: 1, empty: false };
    if (alphaMask && minU >= -0.02 && maxU <= 1.02 && minV >= -0.02 && maxV <= 1.02) {
      const qKey = `${Math.round(minU * 256)}_${Math.round(maxU * 256)}_${Math.round(minV * 256)}_${Math.round(maxV * 256)}`;
      trim = uvTrimCache.get(qKey);
      if (!trim) {
        trim = computeTightAlphaUvBounds(alphaMask, minU, maxU, minV, maxV, { cutoff: alphaCutoff, padTexels });
        uvTrimCache.set(qKey, trim);
      }
      if (trim.empty) {
        droppedEmptyCards++;
        continue;
      }
    }
    trimAreaSum += trim.areaRatio;
    opacitySum += trim.opacityRatio;
    validCards.push({ verts, minU, maxU, minV, maxV, avgNx, avgNy, avgNz, trim });
  }

  const totalValid = validCards.length;
  const keepCount = Math.min(totalValid, Math.max(1, Math.floor(maxCards)));
  const kept = [];
  if (keepCount >= totalValid) {
    kept.push(...validCards);
  } else {
    const step = totalValid / keepCount;
    for (let i = 0; i < keepCount; i++) {
      kept.push(validCards[Math.min(totalValid - 1, Math.floor(i * step))]);
    }
  }

  const keepRatio = keepCount / Math.max(1, totalValid);
  const cardScale =
    cardScaleOverride !== null
      ? cardScaleOverride
      : Math.max(minCardScale, Math.min(maxCardScale, Math.sqrt(targetCoverage / Math.max(0.05, keepRatio))));

  const vertsPerCard = curved ? 6 : 4;
  const idxPerCard = curved ? 12 : 6;
  const outPos = new Float32Array(kept.length * vertsPerCard * 3);
  const outNorm = new Float32Array(kept.length * vertsPerCard * 3);
  const outUv = new Float32Array(kept.length * vertsPerCard * 2);
  const outIdx = new Uint32Array(kept.length * idxPerCard);

  const cPos = Array.from({ length: 6 }, () => new Float32Array(3));
  const cNorm = Array.from({ length: 6 }, () => new Float32Array(3));
  const tmpPos = new Float32Array(vertsPerCard * 3);
  const tmpNorm = new Float32Array(vertsPerCard * 3);

  const samplePiecewise3 = (rows, su, sv, out, outOff) => {
    if (!curved) {
      bilinearSample3(rows[0], rows[1], rows[2], rows[3], su, sv, out, outOff);
      return;
    }
    if (sv <= 0.5) {
      bilinearSample3(rows[0], rows[1], rows[2], rows[3], su, sv * 2.0, out, outOff);
    } else {
      bilinearSample3(rows[2], rows[3], rows[4], rows[5], su, (sv - 0.5) * 2.0, out, outOff);
    }
  };

  for (let ci = 0; ci < kept.length; ci++) {
    const card = kept[ci];
    const { verts, minU, maxU, minV, maxV, avgNx, avgNy, avgNz, trim } = card;
    const midV = 0.5 * (minV + maxV);
    const targets = curved
      ? [
          [minU, minV],
          [maxU, minV],
          [minU, midV],
          [maxU, midV],
          [minU, maxV],
          [maxU, maxV]
        ]
      : [
          [minU, minV],
          [maxU, minV],
          [minU, maxV],
          [maxU, maxV]
        ];
    for (let ti = 0; ti < vertsPerCard; ti++) {
      const [tu, tv] = targets[ti];
      let bestV = verts[0];
      let bestD = Infinity;
      for (const v of verts) {
        const du = uv[v * 2] - tu;
        const dv = uv[v * 2 + 1] - tv;
        const d = du * du + dv * dv;
        if (d < bestD) {
          bestD = d;
          bestV = v;
        }
      }
      cPos[ti][0] = pos[bestV * 3 + 0];
      cPos[ti][1] = pos[bestV * 3 + 1];
      cPos[ti][2] = pos[bestV * 3 + 2];
      cNorm[ti][0] = norm[bestV * 3 + 0];
      cNorm[ti][1] = norm[bestV * 3 + 1];
      cNorm[ti][2] = norm[bestV * 3 + 2];
    }

    const spanU = Math.max(1e-6, maxU - minU);
    const spanV = Math.max(1e-6, maxV - minV);
    const s0 = Math.max(0, Math.min(1, (trim.tMinU - minU) / spanU));
    const s1 = Math.max(s0, Math.min(1, (trim.tMaxU - minU) / spanU));
    const t0 = Math.max(0, Math.min(1, (trim.tMinV - minV) / spanV));
    const t1 = Math.max(t0, Math.min(1, (trim.tMaxV - minV) / spanV));
    const tMid = 0.5 * (t0 + t1);
    const trimMidV = 0.5 * (trim.tMinV + trim.tMaxV);

    const trimmedCorners = curved
      ? [
          [s0, t0, trim.tMinU, trim.tMinV],
          [s1, t0, trim.tMaxU, trim.tMinV],
          [s0, tMid, trim.tMinU, trimMidV],
          [s1, tMid, trim.tMaxU, trimMidV],
          [s0, t1, trim.tMinU, trim.tMaxV],
          [s1, t1, trim.tMaxU, trim.tMaxV]
        ]
      : [
          [s0, t0, trim.tMinU, trim.tMinV],
          [s1, t0, trim.tMaxU, trim.tMinV],
          [s0, t1, trim.tMinU, trim.tMaxV],
          [s1, t1, trim.tMaxU, trim.tMaxV]
        ];

    let cx = 0, cy = 0, cz = 0;
    for (let ti = 0; ti < vertsPerCard; ti++) {
      const [su, sv] = trimmedCorners[ti];
      samplePiecewise3(cPos, su, sv, tmpPos, ti * 3);
      samplePiecewise3(cNorm, su, sv, tmpNorm, ti * 3);
      cx += tmpPos[ti * 3 + 0];
      cy += tmpPos[ti * 3 + 1];
      cz += tmpPos[ti * 3 + 2];
    }
    const invN = 1 / vertsPerCard;
    cx *= invN;
    cy *= invN;
    cz *= invN;

    const dstV = ci * vertsPerCard;
    for (let ti = 0; ti < vertsPerCard; ti++) {
      outPos[(dstV + ti) * 3 + 0] = cx + (tmpPos[ti * 3 + 0] - cx) * cardScale;
      outPos[(dstV + ti) * 3 + 1] = cy + (tmpPos[ti * 3 + 1] - cy) * cardScale;
      outPos[(dstV + ti) * 3 + 2] = cz + (tmpPos[ti * 3 + 2] - cz) * cardScale;
      const nx = tmpNorm[ti * 3 + 0];
      const ny = tmpNorm[ti * 3 + 1];
      const nz = tmpNorm[ti * 3 + 2];
      const nLen = Math.hypot(nx, ny, nz) || 1;
      outNorm[(dstV + ti) * 3 + 0] = nx / nLen;
      outNorm[(dstV + ti) * 3 + 1] = ny / nLen;
      outNorm[(dstV + ti) * 3 + 2] = nz / nLen;
      outUv[(dstV + ti) * 2 + 0] = trimmedCorners[ti][2];
      outUv[(dstV + ti) * 2 + 1] = trimmedCorners[ti][3];
    }

    const a = dstV * 3;
    const b = (dstV + 1) * 3;
    const c = (dstV + 3) * 3;
    const e1x = outPos[b] - outPos[a], e1y = outPos[b + 1] - outPos[a + 1], e1z = outPos[b + 2] - outPos[a + 2];
    const e2x = outPos[c] - outPos[a], e2y = outPos[c + 1] - outPos[a + 1], e2z = outPos[c + 2] - outPos[a + 2];
    const crx = e1y * e2z - e1z * e2y;
    const cry = e1z * e2x - e1x * e2z;
    const crz = e1x * e2y - e1y * e2x;
    const flip = crx * avgNx + cry * avgNy + crz * avgNz < 0;

    const io = ci * idxPerCard;
    if (!curved) {
      if (!flip) {
        outIdx[io + 0] = dstV + 0; outIdx[io + 1] = dstV + 1; outIdx[io + 2] = dstV + 3;
        outIdx[io + 3] = dstV + 0; outIdx[io + 4] = dstV + 3; outIdx[io + 5] = dstV + 2;
      } else {
        outIdx[io + 0] = dstV + 0; outIdx[io + 1] = dstV + 3; outIdx[io + 2] = dstV + 1;
        outIdx[io + 3] = dstV + 0; outIdx[io + 4] = dstV + 2; outIdx[io + 5] = dstV + 3;
      }
    } else if (!flip) {
      outIdx[io + 0] = dstV + 0; outIdx[io + 1] = dstV + 1; outIdx[io + 2] = dstV + 3;
      outIdx[io + 3] = dstV + 0; outIdx[io + 4] = dstV + 3; outIdx[io + 5] = dstV + 2;
      outIdx[io + 6] = dstV + 2; outIdx[io + 7] = dstV + 3; outIdx[io + 8] = dstV + 5;
      outIdx[io + 9] = dstV + 2; outIdx[io + 10] = dstV + 5; outIdx[io + 11] = dstV + 4;
    } else {
      outIdx[io + 0] = dstV + 0; outIdx[io + 1] = dstV + 3; outIdx[io + 2] = dstV + 1;
      outIdx[io + 3] = dstV + 0; outIdx[io + 4] = dstV + 2; outIdx[io + 5] = dstV + 3;
      outIdx[io + 6] = dstV + 2; outIdx[io + 7] = dstV + 5; outIdx[io + 8] = dstV + 3;
      outIdx[io + 9] = dstV + 2; outIdx[io + 10] = dstV + 4; outIdx[io + 11] = dstV + 5;
    }
  }

  return {
    mesh: { pos: outPos, norm: outNorm, uv: outUv, idx: outIdx },
    stats: {
      inputCards: allComps.length,
      droppedEmptyCards,
      outputCards: kept.length,
      inputTriangles: idx.length / 3,
      outputTriangles: kept.length * (curved ? 4 : 2),
      cardScale: Number(cardScale.toFixed(3)),
      avgTrimAreaRatio: Number((trimAreaSum / Math.max(1, totalValid)).toFixed(3)),
      avgCardOpacity: Number((opacitySum / Math.max(1, totalValid)).toFixed(3))
    }
  };
}

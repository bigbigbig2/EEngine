import zlib from "node:zlib";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffers) {
  let c = 0xffffffff;
  for (const buf of buffers) {
    for (let i = 0; i < buf.length; i++) {
      c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) {
    return a;
  }
  if (pb <= pc) {
    return b;
  }
  return c;
}

/**
 * Pure-Node 8-bit PNG decoder (supports Grayscale, RGB, Gray+Alpha, RGBA, non-interlaced).
 * Returns `{ width, height, rgba: Uint8Array }`.
 */
export function decodePng(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Invalid PNG signature");
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];
  let offset = 8;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk '${type}'`);
    }
    if (type === "IHDR") {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === "IDAT") {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0) {
    throw new Error("PNG missing valid IHDR dimensions");
  }
  if (bitDepth !== 8) {
    throw new Error(`Unsupported PNG bit depth ${bitDepth} (expected 8)`);
  }
  if (interlace !== 0) {
    throw new Error("Interlaced PNG is not supported");
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (channels === 0) {
    throw new Error(`Unsupported PNG color type ${colorType}`);
  }

  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * channels;
  const expectedBytes = height * (stride + 1);
  if (inflated.length < expectedBytes) {
    throw new Error(`PNG IDAT byte length mismatch (${inflated.length} < ${expectedBytes})`);
  }

  const raw = new Uint8Array(height * stride);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[src++];
    const rowOff = y * stride;
    const prevOff = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const xVal = inflated[src++];
      const a = x >= channels ? raw[rowOff + x - channels] : 0;
      const b = y > 0 ? raw[prevOff + x] : 0;
      const c = y > 0 && x >= channels ? raw[prevOff + x - channels] : 0;
      let out = xVal;
      if (filter === 1) {
        out = (xVal + a) & 0xff;
      } else if (filter === 2) {
        out = (xVal + b) & 0xff;
      } else if (filter === 3) {
        out = (xVal + ((a + b) >>> 1)) & 0xff;
      } else if (filter === 4) {
        out = (xVal + paethPredictor(a, b, c)) & 0xff;
      } else if (filter !== 0) {
        throw new Error(`Unsupported PNG scanline filter ${filter}`);
      }
      raw[rowOff + x] = out;
    }
  }

  if (channels === 4) {
    return { width, height, rgba: raw };
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < width * height; i++) {
    const o = i * 4;
    if (channels === 3) {
      rgba[o] = raw[j++];
      rgba[o + 1] = raw[j++];
      rgba[o + 2] = raw[j++];
      rgba[o + 3] = 255;
    } else if (channels === 2) {
      const g = raw[j++];
      const a = raw[j++];
      rgba[o] = g;
      rgba[o + 1] = g;
      rgba[o + 2] = g;
      rgba[o + 3] = a;
    } else {
      const g = raw[j++];
      rgba[o] = g;
      rgba[o + 1] = g;
      rgba[o + 2] = g;
      rgba[o + 3] = 255;
    }
  }
  return { width, height, rgba };
}

function makeChunk(typeStr, data) {
  const typeBuf = Buffer.from(typeStr, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32([typeBuf, data]), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Pure-Node 8-bit RGBA PNG encoder.
 */
export function encodePng({ width, height, rgba }) {
  if (rgba.length !== width * height * 4) {
    throw new RangeError(`RGBA buffer size ${rgba.length} does not match ${width}x${height}x4`);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // non-interlaced

  const stride = width * 4;
  const scanlines = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const dstRow = y * (stride + 1);
    const srcRow = y * stride;
    scanlines[dstRow] = 1; // Sub filter improves compression cleanly for smooth renders.
    for (let x = 0; x < stride; x++) {
      const cur = rgba[srcRow + x];
      const left = x >= 4 ? rgba[srcRow + x - 4] : 0;
      scanlines[dstRow + 1 + x] = (cur - left) & 0xff;
    }
  }
  const compressed = zlib.deflateSync(scanlines, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", compressed),
    makeChunk("IEND", Buffer.alloc(0))
  ]);
}

function asImage(input) {
  return input && input.rgba && input.width ? input : decodePng(input);
}

function round(v, digits = 4) {
  if (!Number.isFinite(v)) {
    return v;
  }
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/**
 * Computes exposure, dynamic-range, color-balance, and blank-frame metrics on a PNG.
 */
export function analyzePng(input) {
  const { width, height, rgba } = asImage(input);
  const pixelCount = width * height;
  const hist = new Uint32Array(256);
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumL = 0;
  let sumL2 = 0;
  let darkCrush = 0;
  let highlightClip = 0;
  let sumSat = 0;

  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4;
    const r = rgba[o] / 255;
    const g = rgba[o + 1] / 255;
    const b = rgba[o + 2] / 255;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const bin = Math.max(0, Math.min(255, Math.round(luma * 255)));
    hist[bin]++;
    sumR += r;
    sumG += g;
    sumB += b;
    sumL += luma;
    sumL2 += luma * luma;
    if (luma < 0.02) {
      darkCrush++;
    }
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    if (maxC >= 253 / 255) {
      highlightClip++;
    }
    if (maxC > 1e-4) {
      sumSat += (maxC - minC) / maxC;
    }
  }

  const percentile = (p) => {
    const target = Math.max(1, Math.ceil(pixelCount * p));
    let acc = 0;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= target) {
        return round(i / 255, 4);
      }
    }
    return 1;
  };

  const meanLuma = sumL / pixelCount;
  const variance = Math.max(0, sumL2 / pixelCount - meanLuma * meanLuma);
  const stdLuma = Math.sqrt(variance);
  const darkCrushPct = (darkCrush / pixelCount) * 100;
  const highlightClipPct = (highlightClip / pixelCount) * 100;

  const warnings = [];
  if (stdLuma < 0.005) {
    warnings.push("Frame is nearly uniform/flat (possible blank render or unlit solid color)");
  }
  if (darkCrushPct > 45) {
    warnings.push(`High dark crush (${round(darkCrushPct, 1)}% of pixels < 2% luma)`);
  }
  if (highlightClipPct > 15) {
    warnings.push(`High highlight clipping (${round(highlightClipPct, 1)}% of pixels >= 99% peak)`);
  }

  return {
    width,
    height,
    pixelCount,
    meanLuma: round(meanLuma, 4),
    stdLuma: round(stdLuma, 4),
    lumaPercentiles: {
      p01: percentile(0.01),
      p05: percentile(0.05),
      p50: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99)
    },
    meanRgb: [round(sumR / pixelCount, 4), round(sumG / pixelCount, 4), round(sumB / pixelCount, 4)],
    meanSaturation: round(sumSat / pixelCount, 4),
    darkCrushPct: round(darkCrushPct, 2),
    highlightClipPct: round(highlightClipPct, 2),
    isFlatOrBlank: stdLuma < 0.005,
    warnings
  };
}

export function resizeRgbaBox(src, dstW, dstH) {
  if (src.width === dstW && src.height === dstH) {
    return { width: dstW, height: dstH, rgba: new Uint8Array(src.rgba) };
  }
  const out = new Uint8Array(dstW * dstH * 4);
  const scaleX = src.width / dstW;
  const scaleY = src.height / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy0 = Math.floor(y * scaleY);
    const sy1 = Math.max(sy0 + 1, Math.min(src.height, Math.ceil((y + 1) * scaleY)));
    for (let x = 0; x < dstW; x++) {
      const sx0 = Math.floor(x * scaleX);
      const sx1 = Math.max(sx0 + 1, Math.min(src.width, Math.ceil((x + 1) * scaleX)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        const row = sy * src.width;
        for (let sx = sx0; sx < sx1; sx++) {
          const o = (row + sx) * 4;
          r += src.rgba[o];
          g += src.rgba[o + 1];
          b += src.rgba[o + 2];
          a += src.rgba[o + 3];
          count++;
        }
      }
      const dstO = (y * dstW + x) * 4;
      out[dstO] = Math.round(r / count);
      out[dstO + 1] = Math.round(g / count);
      out[dstO + 2] = Math.round(b / count);
      out[dstO + 3] = Math.round(a / count);
    }
  }
  return { width: dstW, height: dstH, rgba: out };
}

/**
 * Compares two PNG images (MAE, RMSE, PSNR, 8x8 windowed SSIM, changed-pixel ratio)
 * and renders a high-contrast visual Diff Heatmap PNG.
 */
export function diffPngs(aInput, bInput, options = {}) {
  const a = asImage(aInput);
  let b = asImage(bInput);
  const resized = a.width !== b.width || a.height !== b.height;
  if (resized) {
    b = resizeRgbaBox(b, a.width, a.height);
  }
  const width = a.width;
  const height = a.height;
  const pixelCount = width * height;
  const threshold = options.threshold ?? 2 / 255;
  const amplify = options.amplify ?? 6;
  const heatmapRgba = new Uint8Array(pixelCount * 4);
  const lumaA = new Float32Array(pixelCount);
  const lumaB = new Float32Array(pixelCount);

  let sumAbs = 0;
  let sumSq = 0;
  let maxChannelDelta = 0;
  let changedPixels = 0;

  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4;
    const ar = a.rgba[o] / 255;
    const ag = a.rgba[o + 1] / 255;
    const ab = a.rgba[o + 2] / 255;
    const br = b.rgba[o] / 255;
    const bg = b.rgba[o + 1] / 255;
    const bb = b.rgba[o + 2] / 255;

    const dr = Math.abs(ar - br);
    const dg = Math.abs(ag - bg);
    const db = Math.abs(ab - bb);
    const maxD = Math.max(dr, dg, db);
    const meanD = (dr + dg + db) / 3;

    sumAbs += meanD;
    sumSq += (dr * dr + dg * dg + db * db) / 3;
    if (maxD > maxChannelDelta) {
      maxChannelDelta = maxD;
    }
    if (maxD > threshold) {
      changedPixels++;
    }

    const la = 0.2126 * ar + 0.7152 * ag + 0.0722 * ab;
    const lb = 0.2126 * br + 0.7152 * bg + 0.0722 * bb;
    lumaA[i] = la;
    lumaB[i] = lb;

    const baseGray = Math.round(la * 72);
    if (maxD <= threshold) {
      heatmapRgba[o] = baseGray;
      heatmapRgba[o + 1] = baseGray;
      heatmapRgba[o + 2] = baseGray;
      heatmapRgba[o + 3] = 255;
    } else {
      const t = Math.min(1, maxD * amplify);
      if (t < 0.25) {
        const k = t / 0.25;
        heatmapRgba[o] = Math.round(baseGray * (1 - k));
        heatmapRgba[o + 1] = Math.round(baseGray * (1 - k) + 210 * k);
        heatmapRgba[o + 2] = Math.round(baseGray * (1 - k) + 255 * k);
      } else {
        const k = (t - 0.25) / 0.75;
        heatmapRgba[o] = 255;
        heatmapRgba[o + 1] = Math.round(235 * (1 - k * 0.85));
        heatmapRgba[o + 2] = Math.round(40 * (1 - k));
      }
      heatmapRgba[o + 3] = 255;
    }
  }

  // 8x8 block SSIM (Wang et al. 2004).
  const C1 = 0.01 * 0.01;
  const C2 = 0.03 * 0.03;
  const block = 8;
  let ssimSum = 0;
  let blockCount = 0;
  for (let by = 0; by < height; by += block) {
    const bh = Math.min(block, height - by);
    for (let bx = 0; bx < width; bx += block) {
      const bw = Math.min(block, width - bx);
      const n = bw * bh;
      let muA = 0;
      let muB = 0;
      for (let y = 0; y < bh; y++) {
        const row = (by + y) * width + bx;
        for (let x = 0; x < bw; x++) {
          muA += lumaA[row + x];
          muB += lumaB[row + x];
        }
      }
      muA /= n;
      muB /= n;
      let varA = 0;
      let varB = 0;
      let cov = 0;
      for (let y = 0; y < bh; y++) {
        const row = (by + y) * width + bx;
        for (let x = 0; x < bw; x++) {
          const da = lumaA[row + x] - muA;
          const db = lumaB[row + x] - muB;
          varA += da * da;
          varB += db * db;
          cov += da * db;
        }
      }
      varA /= n;
      varB /= n;
      cov /= n;
      const num = (2 * muA * muB + C1) * (2 * cov + C2);
      const den = (muA * muA + muB * muB + C1) * (varA + varB + C2);
      ssimSum += den > 0 ? num / den : 1;
      blockCount++;
    }
  }

  const mae = sumAbs / pixelCount;
  const mse = sumSq / pixelCount;
  const rmse = Math.sqrt(mse);
  const psnrDb = mse <= 1e-12 ? 99.99 : 10 * Math.log10(1 / mse);
  const ssim = blockCount > 0 ? ssimSum / blockCount : 1;
  const changedPxPct = (changedPixels / pixelCount) * 100;

  return {
    width,
    height,
    resized,
    mae: round(mae, 6),
    rmse: round(rmse, 6),
    psnrDb: round(psnrDb, 2),
    ssim: round(ssim, 5),
    maxChannelDelta: round(maxChannelDelta, 5),
    changedPxPct: round(changedPxPct, 3),
    exactMatch: maxChannelDelta === 0,
    heatmapPng: encodePng({ width, height, rgba: heatmapRgba })
  };
}

// Crisp 5x7 uppercase bitmap font for zero-dependency Contact Sheet labels.
const FONT_5X7 = {
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  "0": [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  "1": [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  "2": [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
  "3": [0x1e, 0x01, 0x01, 0x0e, 0x01, 0x01, 0x1e],
  "4": [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  "5": [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  "6": [0x0e, 0x10, 0x1e, 0x11, 0x11, 0x11, 0x0e],
  "7": [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  "8": [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  "9": [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  "-": [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  "_": [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
  ".": [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
  ":": [0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x0c, 0x00],
  "/": [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
  "(": [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ")": [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  "%": [0x19, 0x1a, 0x02, 0x04, 0x08, 0x0b, 0x13],
  "+": [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  " ": [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]
};

function drawBitmapText(rgba, width, height, x0, y0, text, scale = 2, color = [242, 246, 248]) {
  const upper = String(text ?? "").toUpperCase();
  let cursorX = x0;
  for (let idx = 0; idx < upper.length; idx++) {
    const glyph = FONT_5X7[upper[idx]] ?? FONT_5X7[" "];
    for (let row = 0; row < 7; row++) {
      const bits = glyph[row];
      for (let col = 0; col < 5; col++) {
        if ((bits & (1 << (4 - col))) === 0) {
          continue;
        }
        for (let sy = 0; sy < scale; sy++) {
          const py = y0 + row * scale + sy;
          if (py < 0 || py >= height) {
            continue;
          }
          for (let sx = 0; sx < scale; sx++) {
            const px = cursorX + col * scale + sx;
            if (px < 0 || px >= width) {
              continue;
            }
            const o = (py * width + px) * 4;
            rgba[o] = color[0];
            rgba[o + 1] = color[1];
            rgba[o + 2] = color[2];
            rgba[o + 3] = 255;
          }
        }
      }
    }
    cursorX += 6 * scale;
  }
}

function fillRect(rgba, width, height, x0, y0, w, h, color) {
  const xStart = Math.max(0, x0);
  const yStart = Math.max(0, y0);
  const xEnd = Math.min(width, x0 + w);
  const yEnd = Math.min(height, y0 + h);
  for (let y = yStart; y < yEnd; y++) {
    for (let x = xStart; x < xEnd; x++) {
      const o = (y * width + x) * 4;
      rgba[o] = color[0];
      rgba[o + 1] = color[1];
      rgba[o + 2] = color[2];
      rgba[o + 3] = 255;
    }
  }
}

/**
 * Stitches N PNG buffers into a single labeled Contact Sheet PNG (default 2x2 grid).
 */
export function composeContactSheet(tiles, options = {}) {
  if (!Array.isArray(tiles) || tiles.length === 0) {
    throw new Error("composeContactSheet requires at least one tile");
  }
  const decoded = tiles.map((t) => ({ label: t.label ?? "", image: asImage(t.png) }));
  const columns = options.columns ?? (decoded.length <= 2 ? decoded.length : Math.ceil(Math.sqrt(decoded.length)));
  const rows = Math.ceil(decoded.length / columns);
  const tileWidth = options.tileWidth ?? Math.min(640, decoded[0].image.width);
  const aspect = decoded[0].image.height / Math.max(1, decoded[0].image.width);
  const tileHeight = options.tileHeight ?? Math.max(120, Math.round(tileWidth * aspect));
  const headerHeight = options.headerHeight ?? 26;
  const padding = options.padding ?? 6;

  const cellW = tileWidth;
  const cellH = tileHeight + headerHeight;
  const outW = columns * cellW + (columns + 1) * padding;
  const outH = rows * cellH + (rows + 1) * padding;
  const rgba = new Uint8Array(outW * outH * 4);
  fillRect(rgba, outW, outH, 0, 0, outW, outH, [18, 22, 26]);

  for (let i = 0; i < decoded.length; i++) {
    const col = i % columns;
    const row = Math.floor(i / columns);
    const ox = padding + col * (cellW + padding);
    const oy = padding + row * (cellH + padding);

    fillRect(rgba, outW, outH, ox, oy, cellW, headerHeight, [30, 36, 42]);
    drawBitmapText(rgba, outW, outH, ox + 10, oy + Math.floor((headerHeight - 14) / 2), decoded[i].label, 2, [
      126,
      226,
      196
    ]);

    const resized = resizeRgbaBox(decoded[i].image, tileWidth, tileHeight);
    for (let y = 0; y < tileHeight; y++) {
      const dstStart = ((oy + headerHeight + y) * outW + ox) * 4;
      const srcStart = y * tileWidth * 4;
      rgba.set(resized.rgba.subarray(srcStart, srcStart + tileWidth * 4), dstStart);
    }
  }

  return {
    width: outW,
    height: outH,
    columns,
    rows,
    png: encodePng({ width: outW, height: outH, rgba })
  };
}

import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";
import {
  decodePngAlphaMask,
  computeTightAlphaUvBounds,
  optimizeFoliageCards
} from "../../tools/foliage-cutout-optimizer.mjs";

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function makeTestPng(width, height, bitDepth, colorType, pixelBytes) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const stride = width * channels * (bitDepth === 16 ? 2 : 1);
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    pixelBytes.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

test("R1 decodePngAlphaMask supports 8-bit grayscale, 16-bit grayscale, and RGBA mask-in-R PNGs", () => {
  const w = 16, h = 16;
  const g8 = Buffer.alloc(w * h);
  g8[5 * w + 6] = 220;
  const d8 = decodePngAlphaMask(makeTestPng(w, h, 8, 0, g8));
  assert.equal(d8.alpha[5 * w + 6], 220);
  assert.equal(d8.alpha[0], 0);

  const g16 = Buffer.alloc(w * h * 2);
  g16.writeUInt16BE(0xc800, (7 * w + 8) * 2);
  const d16 = decodePngAlphaMask(makeTestPng(w, h, 16, 0, g16));
  assert.equal(d16.alpha[7 * w + 8], 0xc8);
  assert.equal(d16.alpha[0], 0);

  // RGBA PNG where A=255 everywhere and grayscale mask is stored in R/G/B
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const v = i === 3 * w + 4 ? 240 : 0;
    rgba[i * 4 + 0] = v;
    rgba[i * 4 + 1] = v;
    rgba[i * 4 + 2] = v;
    rgba[i * 4 + 3] = 255;
  }
  const drgba = decodePngAlphaMask(makeTestPng(w, h, 8, 6, rgba));
  assert.equal(drgba.alpha[3 * w + 4], 240);
  assert.equal(drgba.alpha[0], 0);
});

test("R1 computeTightAlphaUvBounds trims transparent borders conservatively and detects empty cards", () => {
  const w = 64, h = 64;
  const alpha = new Uint8Array(w * h);
  for (let y = 16; y < 48; y++) {
    for (let x = 20; x < 44; x++) {
      alpha[y * w + x] = 255;
    }
  }
  const mask = { width: w, height: h, alpha };
  const tight = computeTightAlphaUvBounds(mask, 0, 1, 0, 1, { cutoff: 0.3, padTexels: 2 });
  assert.equal(tight.empty, false);
  assert.ok(tight.areaRatio < 0.45, `expected substantial trim, got ${tight.areaRatio}`);
  assert.ok(tight.tMinU <= 19 / w && tight.tMaxU >= 45 / w, "padTexels preserves bilinear boundary");
  assert.ok(tight.tMinV <= 15 / h && tight.tMaxV >= 49 / h, "padTexels preserves bilinear boundary");

  const empty = computeTightAlphaUvBounds(mask, 0, 0.2, 0, 0.2, { cutoff: 0.3, padTexels: 1 });
  assert.equal(empty.empty, true);
});

test("R1 optimizeFoliageCards collapses multi-tri cards, trims UVs & positions, drops ghost cards, and preserves coverage", () => {
  const w = 64, h = 64;
  const alpha = new Uint8Array(w * h);
  // Opaque leaf sits in [0.25..0.75, 0.25..0.75] of UV space
  for (let y = 16; y < 48; y++) {
    for (let x = 16; x < 48; x++) alpha[y * w + x] = 255;
  }
  const mask = { width: w, height: h, alpha };

  // Build 4 cards (each 6 verts / 4 tris) + 1 completely transparent ghost card
  const pos = [];
  const norm = [];
  const uv = [];
  const idx = [];
  const pushCard = (ox, uMin, uMax, vMin, vMax) => {
    const base = pos.length / 3;
    const pts = [
      [ox, 0, 0, uMin, vMin],
      [ox + 1, 0, 0, uMax, vMin],
      [ox, 0.5, 0.05, uMin, 0.5 * (vMin + vMax)],
      [ox + 1, 0.5, 0.05, uMax, 0.5 * (vMin + vMax)],
      [ox, 1, 0, uMin, vMax],
      [ox + 1, 1, 0, uMax, vMax]
    ];
    for (const [x, y, z, u, v] of pts) {
      pos.push(x, y, z);
      norm.push(0, 0, 1);
      uv.push(u, v);
    }
    idx.push(base, base + 1, base + 3, base, base + 3, base + 2);
    idx.push(base + 2, base + 3, base + 5, base + 2, base + 5, base + 4);
  };
  for (let i = 0; i < 4; i++) pushCard(i * 2, 0, 1, 0, 1);
  pushCard(20, 0, 0.15, 0, 0.15); // empty ghost card

  const mesh = {
    pos: Float32Array.from(pos),
    norm: Float32Array.from(norm),
    uv: Float32Array.from(uv),
    idx: Uint32Array.from(idx)
  };
  const res = optimizeFoliageCards(mesh, {
    maxCards: 2,
    alphaMask: mask,
    alphaCutoff: 0.3,
    padTexels: 1,
    targetCoverage: 0.96,
    maxCardScale: 1.44
  });

  assert.equal(res.stats.inputCards, 5);
  assert.equal(res.stats.droppedEmptyCards, 1);
  assert.equal(res.stats.outputCards, 2);
  assert.equal(res.stats.outputTriangles, 4);
  assert.ok(res.stats.avgTrimAreaRatio < 0.45, "UV rect trimmed tightly around opaque leaf");
  assert.ok(res.stats.cardScale > 1.3 && res.stats.cardScale <= 1.44, `coverage scale expected ~1.385, got ${res.stats.cardScale}`);
  // Verify output UVs are tightly trimmed inside [0.2..0.8]
  for (let i = 0; i < res.mesh.uv.length; i++) {
    assert.ok(res.mesh.uv[i] >= 0.2 && res.mesh.uv[i] <= 0.8, `expected trimmed UV in [0.2..0.8], got ${res.mesh.uv[i]}`);
  }

  // Curved 4-triangle mode preserves 3D mid-rib arch while still trimming transparent UV borders
  const curvedRes = optimizeFoliageCards(mesh, {
    maxCards: 4,
    curved: true,
    alphaMask: mask,
    alphaCutoff: 0.3,
    padTexels: 1,
    targetCoverage: 1.0,
    maxCardScale: 1.15
  });
  assert.equal(curvedRes.stats.outputCards, 4);
  assert.equal(curvedRes.stats.outputTriangles, 16);
  // Mid-row vertices (index 2, 3 of each 6-vertex ribbon) must preserve positive Z arch > corner Z!
  const cornerZ = curvedRes.mesh.pos[0 * 3 + 2];
  const midZ = curvedRes.mesh.pos[2 * 3 + 2];
  assert.ok(midZ > cornerZ + 0.015, `expected curved 4-tri ribbon midZ (${midZ}) > cornerZ (${cornerZ})`);
});

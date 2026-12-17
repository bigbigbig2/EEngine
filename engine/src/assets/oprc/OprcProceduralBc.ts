/**
 * Binary `OPRT` v1 tile payload contract & synchronous FIPS 180-4 SHA-256 helper for
 * `oprc-procedural-bc` single-kernel WebGPU Virtual Texture synthesis (`FusedOprcProceduralBc7Bc5CS`).
 */

export const OPRT_MAGIC = 0x5452504f; // "OPRT"
export const OPRT_VERSION = 1;
export const OPRT_HEADER_BYTES = 48;

export const OPRT_FLAG_IS_TAIL = 1 << 0;
export const OPRT_FLAG_HAS_ALPHA = 1 << 1;
export const OPRT_FLAG_HAS_WOOD = 1 << 2;
export const OPRT_FLAG_HAS_SDF = 1 << 3;

export const OPRT_SDF_CODEBOOK_WORDS = 68; // 64 words (16x16 i8 atoms) + 4 words (8x f16 levels)
export const OPRT_SDF_MASK_WORDS = 41; // ceil(36*36 / 32) = 41 u32 active-block bits
export const OPRT_SDF_TOKEN_WORDS = 324; // 36*36 / 4 = 324 u32 (1 byte token per 4x4 block)
export const OPRT_SDF_TOTAL_WORDS =
  OPRT_SDF_CODEBOOK_WORDS + OPRT_SDF_MASK_WORDS + OPRT_SDF_TOKEN_WORDS; // 433 words = 1732 B

export interface OprcProceduralTilePayload {
  readonly flags: number;
  readonly width: number;
  readonly height: number;
  readonly gridW: number;
  readonly gridH: number;
  readonly splatCount: number;
  readonly tileOriginX: number;
  readonly tileOriginY: number;
  readonly mipLevel: number;
  readonly materialSeed: number;
  readonly gritDiffuse: number;
  readonly gritNormal: number;
  readonly woodAmp: number;
  readonly normalGain: number;
  /** Regular tile: 19*19*2 = 722 words; Tail tile: 36*36*3 = 3888 words. */
  readonly baseGridWords: Uint32Array;
  /** `splatCount * 3` words (`[mx|my f16x2, invUx|invUy f16x2, suOverSv|amp f16x2]`). */
  readonly splatWords: Uint32Array;
  /** `433` words when `OPRT_FLAG_HAS_SDF` is set, else empty (`0` words). */
  readonly sdfWords: Uint32Array;
}

export function packOprcTilePayload(tile: OprcProceduralTilePayload): Uint8Array {
  const isTail = (tile.flags & OPRT_FLAG_IS_TAIL) !== 0;
  const hasSdf = (tile.flags & OPRT_FLAG_HAS_SDF) !== 0;
  const expectedBaseWords = tile.gridW * tile.gridH * (isTail ? 3 : 2);
  if (tile.baseGridWords.length !== expectedBaseWords) {
    throw new RangeError(
      `OPRT baseGridWords length mismatch: got ${tile.baseGridWords.length}, expected ${expectedBaseWords}`
    );
  }
  if (tile.splatWords.length !== tile.splatCount * 3) {
    throw new RangeError("OPRT splatWords length mismatch");
  }
  const expectedSdfWords = hasSdf ? OPRT_SDF_TOTAL_WORDS : 0;
  if (tile.sdfWords.length !== expectedSdfWords) {
    throw new RangeError("OPRT sdfWords length mismatch");
  }

  const bodyWords =
    tile.baseGridWords.length + tile.splatWords.length + tile.sdfWords.length;
  const totalBytes = OPRT_HEADER_BYTES + bodyWords * 4;
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);

  view.setUint32(0, OPRT_MAGIC, true);
  view.setUint16(4, OPRT_VERSION, true);
  view.setUint16(6, tile.flags & 0xffff, true);
  view.setUint16(8, tile.width, true);
  view.setUint16(10, tile.height, true);
  view.setUint16(12, tile.gridW, true);
  view.setUint16(14, tile.gridH, true);
  view.setUint16(16, tile.splatCount, true);
  view.setUint16(18, 0, true);
  view.setInt32(20, tile.tileOriginX | 0, true);
  view.setInt32(24, tile.tileOriginY | 0, true);
  view.setUint32(
    28,
    ((tile.mipLevel & 0xff) | ((tile.materialSeed & 0xffffff) << 8)) >>> 0,
    true
  );
  view.setFloat32(32, tile.gritDiffuse, true);
  view.setFloat32(36, tile.gritNormal, true);
  view.setFloat32(40, tile.woodAmp, true);
  view.setFloat32(44, tile.normalGain, true);

  const dstWords = new Uint32Array(out.buffer, OPRT_HEADER_BYTES, bodyWords);
  let cursor = 0;
  dstWords.set(tile.baseGridWords, cursor);
  cursor += tile.baseGridWords.length;
  if (tile.splatWords.length > 0) {
    dstWords.set(tile.splatWords, cursor);
    cursor += tile.splatWords.length;
  }
  if (tile.sdfWords.length > 0) {
    dstWords.set(tile.sdfWords, cursor);
  }
  return out;
}

export function unpackOprcTilePayload(bytes: Uint8Array): OprcProceduralTilePayload {
  if (bytes.byteLength < OPRT_HEADER_BYTES || (bytes.byteLength & 3) !== 0) {
    throw new RangeError("OPRT tile payload truncated or unaligned");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== OPRT_MAGIC || view.getUint16(4, true) !== OPRT_VERSION) {
    throw new Error("Unsupported OPRT tile payload magic/version");
  }
  const flags = view.getUint16(6, true);
  const width = view.getUint16(8, true);
  const height = view.getUint16(10, true);
  const gridW = view.getUint16(12, true);
  const gridH = view.getUint16(14, true);
  const splatCount = view.getUint16(16, true);
  const tileOriginX = view.getInt32(20, true);
  const tileOriginY = view.getInt32(24, true);
  const mipAndSeed = view.getUint32(28, true);
  const mipLevel = mipAndSeed & 0xff;
  const materialSeed = mipAndSeed >>> 8;
  const gritDiffuse = view.getFloat32(32, true);
  const gritNormal = view.getFloat32(36, true);
  const woodAmp = view.getFloat32(40, true);
  const normalGain = view.getFloat32(44, true);

  const isTail = (flags & OPRT_FLAG_IS_TAIL) !== 0;
  const hasSdf = (flags & OPRT_FLAG_HAS_SDF) !== 0;
  const baseWordCount = gridW * gridH * (isTail ? 3 : 2);
  const splatWordCount = splatCount * 3;
  const sdfWordCount = hasSdf ? OPRT_SDF_TOTAL_WORDS : 0;
  const expectedBytes = OPRT_HEADER_BYTES + (baseWordCount + splatWordCount + sdfWordCount) * 4;
  if (bytes.byteLength !== expectedBytes) {
    throw new Error(
      `OPRT payload byte extent mismatch: got ${bytes.byteLength}, expected ${expectedBytes}`
    );
  }

  const aligned =
    ((bytes.byteOffset + OPRT_HEADER_BYTES) & 3) === 0
      ? new Uint32Array(
          bytes.buffer,
          bytes.byteOffset + OPRT_HEADER_BYTES,
          baseWordCount + splatWordCount + sdfWordCount
        )
      : new Uint32Array(bytes.slice(OPRT_HEADER_BYTES).buffer);

  return {
    flags,
    width,
    height,
    gridW,
    gridH,
    splatCount,
    tileOriginX,
    tileOriginY,
    mipLevel,
    materialSeed,
    gritDiffuse,
    gritNormal,
    woodAmp,
    normalGain,
    baseGridWords: aligned.subarray(0, baseWordCount),
    splatWords: aligned.subarray(baseWordCount, baseWordCount + splatWordCount),
    sdfWords: aligned.subarray(
      baseWordCount + splatWordCount,
      baseWordCount + splatWordCount + sdfWordCount
    )
  };
}

// Precomputed O(1) LUTs eliminating millions of Math.pow() calls during PBR SpecGloss -> MetalRough
const SRGB_TO_LIN_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LIN_LUT[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

const LIN_TO_SRGB_LUT_STEPS = 4096;
const LIN_TO_SRGB_LUT = new Uint8Array(LIN_TO_SRGB_LUT_STEPS + 1);
for (let i = 0; i <= LIN_TO_SRGB_LUT_STEPS; i++) {
  const c = i / LIN_TO_SRGB_LUT_STEPS;
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  LIN_TO_SRGB_LUT[i] = Math.min(255, Math.max(0, Math.round(s * 255)));
}

export function srgbByteToLinear(u8: number): number {
  const idx = u8 <= 0 ? 0 : u8 >= 255 ? 255 : u8 | 0;
  return SRGB_TO_LIN_LUT[idx]!;
}

export function linearToSrgbByte(lin: number): number {
  if (lin <= 0) return 0;
  if (lin >= 1) return 255;
  return LIN_TO_SRGB_LUT[(lin * LIN_TO_SRGB_LUT_STEPS + 0.5) | 0]!;
}

// --- Fast Zero-Allocation FIPS 180-4 SHA-256 (exact match with WebCrypto SHA-256) ---

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

const shaW = new Uint32Array(64);
const shaDigestOut = new Uint32Array(8);
const HEX_LUT: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

function sha256Core(data: Uint8Array): Uint32Array {
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const len = data.byteLength;
  const bitLenHi = Math.floor((len * 8) / 4294967296);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;

  const processBlock = (src: Uint8Array, off: number): void => {
    for (let i = 0; i < 16; i++) {
      const p = off + i * 4;
      shaW[i] =
        ((src[p]! << 24) | (src[p + 1]! << 16) | (src[p + 2]! << 8) | src[p + 3]!) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const w15 = shaW[i - 15]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const w2 = shaW[i - 2]!;
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      shaW[i] = (shaW[i - 16]! + s0 + shaW[i - 7]! + s1) >>> 0;
    }

    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + shaW[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  };

  const fullBlocksEnd = len - (len % 64);
  for (let off = 0; off < fullBlocksEnd; off += 64) {
    processBlock(data, off);
  }

  const tailBytes = paddedLen - fullBlocksEnd;
  const tail = new Uint8Array(tailBytes);
  tail.set(data.subarray(fullBlocksEnd));
  tail[len - fullBlocksEnd] = 0x80;
  const dv = new DataView(tail.buffer);
  dv.setUint32(tailBytes - 8, bitLenHi, false);
  dv.setUint32(tailBytes - 4, bitLenLo, false);
  for (let off = 0; off < tailBytes; off += 64) {
    processBlock(tail, off);
  }

  shaDigestOut[0] = h0;
  shaDigestOut[1] = h1;
  shaDigestOut[2] = h2;
  shaDigestOut[3] = h3;
  shaDigestOut[4] = h4;
  shaDigestOut[5] = h5;
  shaDigestOut[6] = h6;
  shaDigestOut[7] = h7;
  return shaDigestOut;
}

export function sha256BytesSync(data: Uint8Array): Uint8Array {
  const words = sha256Core(data);
  const out = new Uint8Array(32);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) {
    dv.setUint32(i * 4, words[i]!, false);
  }
  return out;
}

export function sha256HexSync(data: Uint8Array): string {
  const words = sha256Core(data);
  const wordHex = (w: number): string =>
    HEX_LUT[(w >>> 24) & 0xff]! +
    HEX_LUT[(w >>> 16) & 0xff]! +
    HEX_LUT[(w >>> 8) & 0xff]! +
    HEX_LUT[w & 0xff]!;

  return (
    wordHex(words[0]!) +
    wordHex(words[1]!) +
    wordHex(words[2]!) +
    wordHex(words[3]!) +
    wordHex(words[4]!) +
    wordHex(words[5]!) +
    wordHex(words[6]!) +
    wordHex(words[7]!)
  );
}

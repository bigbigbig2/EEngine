/**
 * OEG-PROC (`TILING47` `OP2*` + `PROPS98 ` `OP4*`) Material Decoder & `oprc-procedural-bc`
 * Virtual Texture Triple Producer for `EEngine`.
 *
 * Reconstructs all 145 Bistro procedural material sets (`OP2C`, `OP2T`, `OP2D`, `OP2A`, `OP4I/J/U/W`,
 * `OP4S/T/V/X`) from their sparse `8x8` DCT, 15-parameter UV-island curvature recipes, `Image-GS`
 * 2D anisotropic Gaussian strokes, and 1-byte `SDF-16` `4x4` micro-contour codebooks, emitting
 * 3-plane `oprc-procedural-bc` `ImageTextureSource` virtual triples (`color-rgba`, `normal-xy`, `data-rgb`,
 * plus resident `exact-r` coverage pyramids for `MASK` foliage) served from a single bounded memory slab.
 */

import { Color } from "../../core/Color.js";
import { DrawSide, TransparencyMode } from "../../material/enums.js";
import { StandardMaterial } from "../../material/StandardMaterial.js";
import { Texture } from "../../texture/Texture.js";
import type { AssetRangeRead } from "../AssetRangeScheduler.js";
import {
  IMAGE_PAGE_GUTTER,
  IMAGE_PAGE_INTERIOR,
  IMAGE_PAGE_SIZE,
  IMAGE_TAIL_ORIGINS
} from "../ImageTexturePages.js";
import type { ImagePayloadLocation } from "../ImageTexturePayload.js";
import {
  imageMipCount,
  imageTailFirst,
  type ImageTextureDirectory,
  type ImageTextureItem,
  type ImageTexturePlane
} from "../ImageTextureProduct.js";
import { ImageTextureSource } from "../ImageTextureSource.js";
import type { OprcParsedContainer } from "./OprcContainer.js";
import {
  float32ToFloat16Bits,
  packFloat16x2,
  type OprcDecodedMesh,
  type OprcMaterialMeta
} from "./OprcDirectVgProducer.js";
import {
  OPRT_FLAG_HAS_ALPHA,
  OPRT_FLAG_HAS_SDF,
  OPRT_FLAG_HAS_WOOD,
  OPRT_FLAG_IS_TAIL,
  OPRT_SDF_TOTAL_WORDS,
  linearToSrgbByte,
  packOprcTilePayload,
  sha256HexSync,
  srgbByteToLinear
} from "./OprcProceduralBc.js";
import { decompressOprcZstd } from "./OprcZstd.js";

const CHF_DIFF = 1;
const CHF_DDNA = 2;
const CHF_SPEC = 4;
const CHF_GLOSS_VAR = 8;
const CHF_SPEC_VAR = 16;
const CHF_SPEC_COLOR = 32;
const CHF_ALPHA = 64;
const CHF_EMI = 128;

const QS_17 = new Float32Array([
  0.5, 2.0, 5.0, 10.0, 18.0, 28.0, 38.0, 45.0, 50.0,
  55.0, 62.0, 72.0, 82.0, 90.0, 95.0, 98.0, 99.5
]);

const SU_MIN = 0.48;
const SU_MAX = 5.20;
const SV_MIN = 0.42;
const SV_MAX = 1.85;
const LOG_SU_MIN = Math.log(SU_MIN);
const LOG_SU_SPAN = Math.log(SU_MAX) - LOG_SU_MIN;
const LOG_SV_MIN = Math.log(SV_MIN);
const LOG_SV_SPAN = Math.log(SV_MAX) - LOG_SV_MIN;

// Precompute 8x8 DCT basis T[k*8 + n] and frequency weight W8[u*8 + v]
const DCT_T8 = new Float32Array(64);
const DCT_W8 = new Float32Array(64);
for (let k = 0; k < 8; k++) {
  const alpha = k === 0 ? Math.sqrt(1 / 8) : Math.sqrt(2 / 8);
  for (let n = 0; n < 8; n++) {
    DCT_T8[k * 8 + n] = alpha * Math.cos((Math.PI * (2 * n + 1) * k) / 16);
    DCT_W8[k * 8 + n] = 1 + 0.30 * (k + n);
  }
}

const f16ExpLut = new Float32Array(65536);
{
  const f32Tmp = new Float32Array(1);
  const u32Tmp = new Uint32Array(f32Tmp.buffer);
  for (let bits = 0; bits < 65536; bits++) {
    const s = (bits & 0x8000) << 16;
    const e = (bits >>> 10) & 0x1f;
    const m = bits & 0x03ff;
    if (e === 0) {
      if (m === 0) {
        u32Tmp[0] = s;
      } else {
        let mm = m;
        let ee = -14;
        while ((mm & 0x0400) === 0) {
          mm <<= 1;
          ee--;
        }
        u32Tmp[0] = s | ((ee + 127) << 23) | ((mm & 0x03ff) << 13);
      }
    } else if (e === 31) {
      u32Tmp[0] = s | 0x7f800000 | (m << 13);
    } else {
      u32Tmp[0] = s | ((e - 15 + 127) << 23) | (m << 13);
    }
    f16ExpLut[bits] = f32Tmp[0]!;
  }
}

function readF16Array(buf: Uint8Array, pos: number, count: number): Float32Array {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = f16ExpLut[view.getUint16(pos + i * 2, true)]!;
  }
  return out;
}

function getBitMsb(buf: Uint8Array, offset: number, bitIdx: number): boolean {
  return ((buf[offset + (bitIdx >>> 3)]! >>> (7 - (bitIdx & 7))) & 1) !== 0;
}

interface SparseGrid {
  readonly C: number;
  readonly H: number;
  readonly W: number;
  readonly planes: readonly Int16Array[];
}

function unpackSparseIntGrid(buf: Uint8Array, offset: number): { readonly grid: SparseGrid; readonly nextPos: number } {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const C = view.getUint16(offset, true);
  const H = view.getUint16(offset + 2, true);
  const W = view.getUint16(offset + 4, true);
  let pos = offset + 6;
  const bh = (H / 8) | 0;
  const bw = (W / 8) | 0;
  const nBlks = bh * bw;
  const planes: Int16Array[] = new Array(C);

  for (let c = 0; c < C; c++) {
    const plane = new Int16Array(H * W);
    planes[c] = plane;
    const actLen = view.getUint32(pos, true); pos += 4;
    const actOff = pos; pos += actLen;
    const nAct = view.getUint32(pos, true); pos += 4;
    if (nAct === 0) continue;

    const nNz = view.getUint32(pos, true);
    const lNz = view.getUint32(pos + 4, true);
    const lSg = view.getUint32(pos + 8, true);
    const lGt = view.getUint32(pos + 12, true);
    const isU16 = buf[pos + 16]! !== 0;
    pos += 17;

    const nzOff = pos; pos += lNz;
    const sgOff = pos; pos += lSg;
    const gtOff = pos; pos += lGt;
    const lRem = view.getUint32(pos, true); pos += 4;
    const remOff = pos; pos += lRem;

    let nzCursor = 0;
    let remCursor = 0;
    let actIdx = 0;

    for (let bi = 0; bi < nBlks; bi++) {
      if (!getBitMsb(buf, actOff, bi)) continue;
      const by = (bi / bw) | 0;
      const bx = bi - by * bw;
      const baseBit = actIdx * 64;
      actIdx++;
      for (let k = 0; k < 64; k++) {
        if (!getBitMsb(buf, nzOff, baseBit + k)) continue;
        const neg = getBitMsb(buf, sgOff, nzCursor);
        const gt1 = getBitMsb(buf, gtOff, nzCursor);
        nzCursor++;
        let mag = 1;
        if (gt1) {
          const r = isU16
            ? view.getUint16(remOff + remCursor * 2, true)
            : buf[remOff + remCursor]!;
          remCursor++;
          mag = r + 2;
        }
        const ky = k >>> 3;
        const kx = k & 7;
        plane[(by * 8 + ky) * W + (bx * 8 + kx)] = neg ? -mag : mag;
      }
    }
  }
  return { grid: { C, H, W, planes }, nextPos: pos };
}

const dctTmp = new Float32Array(64);
const dctBlk = new Float32Array(64);

function dct8DecodePlane(q: Int16Array, H: number, W: number, baseStep: number): Float32Array {
  const out = new Float32Array(H * W);
  const bh = (H / 8) | 0;
  const bw = (W / 8) | 0;
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      let hasNz = false;
      for (let u = 0; u < 8; u++) {
        const rowOff = (by * 8 + u) * W + bx * 8;
        for (let v = 0; v < 8; v++) {
          const qv = q[rowOff + v]!;
          if (qv !== 0) hasNz = true;
          dctBlk[u * 8 + v] = qv * baseStep * DCT_W8[u * 8 + v]!;
        }
      }
      if (!hasNz) continue;
      // tmp[i, v] = sum_u T[u, i] * dctBlk[u, v]
      for (let i = 0; i < 8; i++) {
        for (let v = 0; v < 8; v++) {
          let s = 0;
          for (let u = 0; u < 8; u++) {
            s += DCT_T8[u * 8 + i]! * dctBlk[u * 8 + v]!;
          }
          dctTmp[i * 8 + v] = s;
        }
      }
      // rec[i, l] = sum_v dctTmp[i, v] * T[v, l]
      for (let i = 0; i < 8; i++) {
        const dstRow = (by * 8 + i) * W + bx * 8;
        for (let l = 0; l < 8; l++) {
          let s = 0;
          for (let v = 0; v < 8; v++) {
            s += dctTmp[i * 8 + v]! * DCT_T8[v * 8 + l]!;
          }
          out[dstRow + l] = s;
        }
      }
    }
  }
  return out;
}

function sampleBilinear1(src: Float32Array, sw: number, sh: number, u01: number, v01: number): number {
  const fx = Math.max(0, Math.min(sw - 1, u01 * sw - 0.5));
  const fy = Math.max(0, Math.min(sh - 1, v01 * sh - 0.5));
  const x0 = fx | 0;
  const y0 = fy | 0;
  const x1 = Math.min(sw - 1, x0 + 1);
  const y1 = Math.min(sh - 1, y0 + 1);
  const wx = fx - x0;
  const wy = fy - y0;
  const a = src[y0 * sw + x0]!;
  const b = src[y0 * sw + x1]!;
  const c = src[y1 * sw + x0]!;
  const d = src[y1 * sw + x1]!;
  return (a + (b - a) * wx) * (1 - wy) + (c + (d - c) * wx) * wy;
}

function resizeBilinear1(src: Float32Array, sw: number, sh: number, dw: number, dh: number): Float32Array {
  if (sw === dw && sh === dh) return src;
  const out = new Float32Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const v = (y + 0.5) / dh;
    for (let x = 0; x < dw; x++) {
      out[y * dw + x] = sampleBilinear1(src, sw, sh, (x + 0.5) / dw, v);
    }
  }
  return out;
}

function resizeBilinear3(src: Float32Array, sw: number, sh: number, dw: number, dh: number): Float32Array {
  if (sw === dw && sh === dh) return src;
  const out = new Float32Array(dw * dh * 3);
  for (let y = 0; y < dh; y++) {
    const fy = Math.max(0, Math.min(sh - 1, ((y + 0.5) / dh) * sh - 0.5));
    const y0 = fy | 0;
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < dw; x++) {
      const fx = Math.max(0, Math.min(sw - 1, ((x + 0.5) / dw) * sw - 0.5));
      const x0 = fx | 0;
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = fx - x0;
      const i00 = (y0 * sw + x0) * 3;
      const i10 = (y0 * sw + x1) * 3;
      const i01 = (y1 * sw + x0) * 3;
      const i11 = (y1 * sw + x1) * 3;
      const dst = (y * dw + x) * 3;
      for (let c = 0; c < 3; c++) {
        const a = src[i00 + c]!;
        const b = src[i10 + c]!;
        const cc = src[i01 + c]!;
        const d = src[i11 + c]!;
        out[dst + c] = (a + (b - a) * wx) * (1 - wy) + (cc + (d - cc) * wx) * wy;
      }
    }
  }
  return out;
}

function ycocgToRgb(
  Y: Float32Array,
  yh: number,
  yw: number,
  Co: Float32Array,
  ch: number,
  cw: number,
  Cg: Float32Array
): Float32Array {
  const coHi = resizeBilinear1(Co, cw, ch, yw, yh);
  const cgHi = resizeBilinear1(Cg, cw, ch, yw, yh);
  const out = new Float32Array(yh * yw * 3);
  for (let i = 0; i < yh * yw; i++) {
    const y = Y[i]!;
    const co = coHi[i]!;
    const cg = cgHi[i]!;
    out[i * 3] = Math.min(1, Math.max(0, y + co - cg));
    out[i * 3 + 1] = Math.min(1, Math.max(0, y + cg));
    out[i * 3 + 2] = Math.min(1, Math.max(0, y - co - cg));
  }
  return out;
}

function matchCdf17InPlace(arr: Float32Array, targetQ: Float32Array): void {
  const span = targetQ[16]! - targetQ[0]!;
  if (span < 1e-4) {
    arr.fill(targetQ[8]!);
    return;
  }
  const step = Math.max(1, Math.floor(arr.length / 2048));
  const subLen = Math.ceil(arr.length / step);
  const sub = new Float32Array(subLen);
  let k = 0;
  for (let i = 0; i < arr.length; i += step) sub[k++] = arr[i]!;
  sub.sort();

  const srcQ = new Float32Array(17);
  for (let q = 0; q < 17; q++) {
    const pos = (QS_17[q]! / 100) * (subLen - 1);
    const i0 = Math.floor(pos);
    const i1 = Math.min(subLen - 1, i0 + 1);
    const f = pos - i0;
    const raw = sub[i0]! * (1 - f) + sub[i1]! * f + q * 6e-7;
    srcQ[q] = q === 0 ? raw : Math.max(srcQ[q - 1]! + 1e-6, raw);
  }
  if (srcQ[16]! - srcQ[0]! < 1e-5) {
    arr.fill(targetQ[8]!);
    return;
  }

  for (let i = 0; i < arr.length; i++) {
    const x = arr[i]!;
    if (x <= srcQ[0]!) {
      arr[i] = targetQ[0]!;
    } else if (x >= srcQ[16]!) {
      arr[i] = targetQ[16]!;
    } else {
      let lo = 0;
      let hi = 16;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >>> 1;
        if (srcQ[mid]! <= x) lo = mid;
        else hi = mid;
      }
      const t = (x - srcQ[lo]!) / Math.max(1e-7, srcQ[hi]! - srcQ[lo]!);
      arr[i] = targetQ[lo]! + (targetQ[hi]! - targetQ[lo]!) * t;
    }
  }
}

function hashSeed32(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

class SplitMixRng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  nextU32(): number {
    this.s = (this.s + 0x9e3779b9) >>> 0;
    let z = this.s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  }
  nextInt(maxExclusive: number): number {
    return maxExclusive <= 1 ? 0 : this.nextU32() % maxExclusive;
  }
  nextUniform(lo: number, hi: number): number {
    return lo + (this.nextU32() / 4294967296) * (hi - lo);
  }
}

interface DecodedImageGsSplat {
  readonly mx: number;
  readonly my: number;
  readonly cosOverSu: number;
  readonly sinOverSu: number;
  readonly suOverSv: number;
  readonly amp: number;
  readonly radiusPx: number;
}

interface DecodedSdf16Layer {
  readonly gh: number;
  readonly gw: number;
  readonly codebookWords: Uint32Array; // 68 u32 words (64 atom i8 words + 4 f16 level words)
  readonly activeMask: Uint8Array; // gh * gw (0 or 1)
  readonly cellTokens: Uint8Array; // gh * gw (token byte)
}

function unpackDeltaVar(buf: Uint8Array, offset: number, n: number): Int32Array {
  const out = new Int32Array(n);
  if (n === 0) return out;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let bp = offset;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[bp++]!;
    let d: number;
    if (b === 0x80) {
      d = view.getInt16(bp, true);
      bp += 2;
    } else {
      d = b >= 128 ? b - 256 : b;
    }
    acc += d;
    out[i] = acc;
  }
  return out;
}

function decodeImageGs2dSplats(
  raw: Uint8Array,
  pos: number,
  targetW: number,
  targetH: number
): DecodedImageGsSplat[] {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const Nk = view.getUint32(pos, true);
  if (Nk === 0) return [];
  const H = view.getUint16(pos + 4, true);
  const W = view.getUint16(pos + 6, true);
  const C = raw[pos + 8]!;
  const R = raw[pos + 9]!;
  const ampStep = view.getFloat32(pos + 10, true);
  const lx = view.getUint32(pos + 14, true);
  const ly = view.getUint32(pos + 18, true);
  let cur = pos + 22;
  const qx = unpackDeltaVar(raw, cur, Nk); cur += lx;
  const qy = unpackDeltaVar(raw, cur, Nk); cur += ly;
  const shapeOff = cur; cur += Nk * 2;
  const qaOff = cur;

  const scaleX = targetW / Math.max(1, W);
  const scaleY = targetH / Math.max(1, H);
  const scaleAvg = 0.5 * (scaleX + scaleY);
  const splats: DecodedImageGsSplat[] = new Array(Nk);
  for (let i = 0; i < Nk; i++) {
    const sh = view.getUint16(shapeOff + i * 2, true);
    const mx = qx[i]! * 0.5 * scaleX;
    const my = qy[i]! * 0.5 * scaleY;
    const th = (((sh >>> 10) & 63) / 63) * Math.PI;
    const su = Math.exp(LOG_SU_MIN + (((sh >>> 5) & 31) / 31) * LOG_SU_SPAN) * scaleAvg;
    const sv = Math.exp(LOG_SV_MIN + ((sh & 31) / 31) * LOG_SV_SPAN) * scaleAvg;
    const q0 = (raw[qaOff + i]! << 24) >> 24;
    const amp =
      C === 1
        ? q0 * ampStep
        : Math.hypot(
            q0 * ampStep,
            (((raw[qaOff + Nk + i] ?? 0) << 24) >> 24) * ampStep,
            (((raw[qaOff + 2 * Nk + i] ?? 0) << 24) >> 24) * ampStep
          );
    const ct = Math.cos(th);
    const st = Math.sin(th);
    splats[i] = {
      mx,
      my,
      cosOverSu: ct / su,
      sinOverSu: st / su,
      suOverSv: su / sv,
      amp,
      radiusPx: Math.max(R * scaleAvg + 1, Math.max(su, sv) * 3.2)
    };
  }
  return splats;
}

function decodeSdf16Layer(
  raw: Uint8Array,
  pos: number,
  He: number,
  We: number
): { readonly layer: DecodedSdf16Layer | null; readonly nextPos: number } {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const nAct = view.getUint32(pos, true);
  pos += 4;
  const cbOff = pos;
  pos += 256;
  const lv8 = readF16Array(raw, pos, 8);
  pos += 16;
  const gh = (He / 4) | 0;
  const gw = (We / 4) | 0;
  if (nAct === 0) {
    return { layer: null, nextPos: pos };
  }

  // Normalize 16x16 i8 atoms just like vector_decoder.py:81-82, then re-quantize to [-127..127]
  const codebookWords = new Uint32Array(68);
  const cbBytes = new Uint8Array(codebookWords.buffer, 0, 256);
  for (let atom = 0; atom < 16; atom++) {
    let norm2 = 0;
    for (let k = 0; k < 16; k++) {
      const v = ((raw[cbOff + atom * 16 + k]! << 24) >> 24) / 127;
      norm2 += v * v;
    }
    const invNorm = 1 / Math.max(1e-6, Math.sqrt(norm2));
    for (let k = 0; k < 16; k++) {
      const v = (((raw[cbOff + atom * 16 + k]! << 24) >> 24) / 127) * invNorm;
      const qi = Math.max(-127, Math.min(127, Math.round(v * 127)));
      cbBytes[atom * 16 + k] = qi & 0xff;
    }
  }
  for (let j = 0; j < 4; j++) {
    codebookWords[64 + j] = packFloat16x2(lv8[j * 2]!, lv8[j * 2 + 1]!);
  }

  const nCells = gh * gw;
  const maskBytes = (nCells + 7) >>> 3;
  const maskOff = pos;
  pos += maskBytes;
  const tokOff = pos;
  pos += nAct;

  const activeMask = new Uint8Array(nCells);
  const cellTokens = new Uint8Array(nCells);
  let actCursor = 0;
  for (let i = 0; i < nCells; i++) {
    if (getBitMsb(raw, maskOff, i)) {
      activeMask[i] = 1;
      cellTokens[i] = raw[tokOff + actCursor++]!;
    }
  }
  return {
    layer: { gh, gw, codebookWords, activeMask, cellTokens },
    nextPos: pos
  };
}

/** Converts Lumberyard Specular-Glossiness `(diff, spec, gloss)` -> OpenPBR/glTF `(baseColorLin, roughness, metallic)`. */
function specGlossToMetalRough(
  dr: number,
  dg: number,
  db: number,
  sr: number,
  sg: number,
  sb: number,
  gloss: number
): [number, number, number, number, number] {
  const rough = Math.min(1, Math.max(0.04, 1 - gloss));
  const maxSpec = Math.max(sr, sg, sb);
  const dielecF0 = 0.08; // Covers full physical dielectric F0 range (IOR 1.33..1.79) without dark-crevice metal false positives
  if (maxSpec <= dielecF0) {
    return [
      Math.min(1, Math.max(0, dr)),
      Math.min(1, Math.max(0, dg)),
      Math.min(1, Math.max(0, db)),
      rough,
      0
    ];
  }
  const pDiff = Math.sqrt(0.299 * dr * dr + 0.587 * dg * dg + 0.114 * db * db);
  const pSpec = Math.sqrt(0.299 * sr * sr + 0.587 * sg * sg + 0.114 * sb * sb);
  let metallic = 0;
  if (pSpec > dielecF0) {
    const a = dielecF0;
    const b = (pDiff * (1 - maxSpec)) / (1 - dielecF0) + pSpec - 2 * dielecF0;
    const c = dielecF0 - pSpec;
    const det = Math.max(0, b * b - 4 * a * c);
    metallic = Math.min(1, Math.max(0, (-b + Math.sqrt(det)) / (2 * a)));
  }
  const oneMinusSpecStrength = 1 - maxSpec;
  const diffScale = oneMinusSpecStrength / Math.max(1e-4, (1 - dielecF0) * (1 - metallic));
  const baseR = Math.min(1, Math.max(0, dr * diffScale * (1 - metallic) + sr * metallic));
  const baseG = Math.min(1, Math.max(0, dg * diffScale * (1 - metallic) + sg * metallic));
  const baseB = Math.min(1, Math.max(0, db * diffScale * (1 - metallic) + sb * metallic));
  return [baseR, baseG, baseB, rough, metallic];
}

interface DecodedRawProceduralPacket {
  readonly logicalW: number;
  readonly logicalH: number;
  readonly baseW: number;
  readonly baseH: number;
  readonly chFlags: number;
  readonly diffRgb: Float32Array;
  /** Optional `diffRgb` with pre-filtered Image-GS + SDF-16 vector strokes baked in for `mip >= 2` and tail tiles. */
  readonly coarseDiffRgb: Float32Array | null;
  readonly nx: Float32Array;
  readonly ny: Float32Array;
  readonly gloss: Float32Array;
  readonly specRgb: Float32Array;
  readonly auxBytes: Uint8Array | null;
  readonly hasAlpha: boolean;
  readonly hasWood: boolean;
  readonly alphaField: Float32Array | null;
  /** Optional `baseW x baseH x 3` sRGB [0..1] spatial emissive map for `CHF_EMI` packets. */
  readonly emissiveField: Float32Array | null;
  readonly gritDiffuse: number;
  readonly gritNormal: number;
  readonly woodAmp: number;
  readonly normalGain: number;
  readonly allowDiffuseScale: boolean;
  readonly splats: readonly DecodedImageGsSplat[];
  readonly sdfLayer: DecodedSdf16Layer | null;
  readonly sdfScaleX: number;
  readonly sdfScaleY: number;
  readonly glossMin: number;
  readonly glossMax: number;
  readonly specMaxLin: readonly [number, number, number];
}

interface DecodedProceduralBase {
  readonly logicalW: number;
  readonly logicalH: number;
  readonly baseW: number;
  readonly baseH: number;
  /** Packed 2x u32 per pixel at `baseW x baseH` (`[srgbRGB|aux, nxU8|nyU8|roughU8|metalU8]`) for `mip 0..1`. */
  readonly baseFieldWords: Uint32Array;
  /** Optional packed 2x u32 per pixel with pre-filtered vector strokes baked in for `mip >= 2` and tail tiles. */
  readonly coarseBaseFieldWords: Uint32Array | null;
  readonly diffuseScale: readonly [number, number, number];
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly hasAlpha: boolean;
  readonly hasWood: boolean;
  /** Optional `baseW x baseH` float32 alpha in `[0, 1]` for `MASK` exact-r coverage mip generation. */
  readonly alphaField: Float32Array | null;
  readonly gritDiffuse: number;
  readonly gritNormal: number;
  readonly woodAmp: number;
  readonly normalGain: number;
  readonly splats: readonly DecodedImageGsSplat[];
  readonly sdfLayer: DecodedSdf16Layer | null;
  readonly sdfScaleX: number;
  readonly sdfScaleY: number;
}

interface PropUvIslandContext {
  readonly bw: number;
  readonly bh: number;
  readonly islMap: Int32Array;
  readonly wearMap: Float32Array;
  readonly dirtMap: Float32Array;
}

function extractConnectedComponents(V: number, tris: Int32Array): { readonly count: number; readonly comp: Int32Array } {
  const parent = new Int32Array(V);
  for (let i = 0; i < V; i++) parent[i] = i;
  const find = (x: number): number => {
    let r = x;
    while (parent[r]! !== r) r = parent[r]!;
    let c = x;
    while (c !== r) {
      const nxt = parent[c]!;
      parent[c] = r;
      c = nxt;
    }
    return r;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra < rb) parent[rb] = ra;
    else if (rb < ra) parent[ra] = rb;
  };
  const T = tris.length / 3;
  for (let t = 0; t < T; t++) {
    const i0 = tris[t * 3]!;
    const i1 = tris[t * 3 + 1]!;
    const i2 = tris[t * 3 + 2]!;
    union(i0, i1);
    union(i1, i2);
  }
  const remap = new Int32Array(V).fill(-1);
  const comp = new Int32Array(V);
  let count = 0;
  for (let i = 0; i < V; i++) {
    const r = find(i);
    let id = remap[r]!;
    if (id < 0) {
      id = count++;
      remap[r] = id;
    }
    comp[i] = id;
  }
  return { count: Math.max(1, count), comp };
}

function computeFastMeshCurvature(pos: Float32Array, tris: Int32Array): { readonly wear: Float32Array; readonly dirt: Float32Array } {
  const V = pos.length / 3;
  const wear = new Float32Array(V);
  const dirt = new Float32Array(V);
  const T = tris.length / 3;
  if (V === 0 || T === 0 || V > 16000) {
    wear.fill(0.15);
    dirt.fill(0.15);
    return { wear, dirt };
  }
  // Zero-allocation TypedArray open-addressing spatial weld on 1024^3 grid (30-bit key)
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < V; i++) {
    const x = pos[i * 3]!, y = pos[i * 3 + 1]!, z = pos[i * 3 + 2]!;
    if (x < minX) minX = x; if (y < minY) minY = y; if (z < minZ) minZ = z;
    if (x > maxX) maxX = x; if (y > maxY) maxY = y; if (z > maxZ) maxZ = z;
  }
  const sx = 1023 / Math.max(1e-5, maxX - minX);
  const sy = 1023 / Math.max(1e-5, maxY - minY);
  const sz = 1023 / Math.max(1e-5, maxZ - minZ);
  let cap = 16;
  while (cap < V * 2) cap <<= 1;
  const mask = cap - 1;
  const hKeys = new Int32Array(cap).fill(-1);
  const hVals = new Int32Array(cap);
  const invWeld = new Int32Array(V);
  let Vw = 0;
  for (let i = 0; i < V; i++) {
    const gx = Math.round((pos[i * 3]! - minX) * sx) & 0x3ff;
    const gy = Math.round((pos[i * 3 + 1]! - minY) * sy) & 0x3ff;
    const gz = Math.round((pos[i * 3 + 2]! - minZ) * sz) & 0x3ff;
    const key = gx | (gy << 10) | (gz << 20);
    let slot = (Math.imul(key, 0x9e3779b1) >>> 0) & mask;
    while (true) {
      const k = hKeys[slot]!;
      if (k === key) {
        invWeld[i] = hVals[slot]!;
        break;
      }
      if (k === -1) {
        const wid = Vw++;
        hKeys[slot] = key;
        hVals[slot] = wid;
        invWeld[i] = wid;
        break;
      }
      slot = (slot + 1) & mask;
    }
  }

  const wPos = new Float32Array(Vw * 3);
  const wCnt = new Float32Array(Vw);
  for (let i = 0; i < V; i++) {
    const w = invWeld[i]!;
    wPos[w * 3] = wPos[w * 3]! + pos[i * 3]!;
    wPos[w * 3 + 1] = wPos[w * 3 + 1]! + pos[i * 3 + 1]!;
    wPos[w * 3 + 2] = wPos[w * 3 + 2]! + pos[i * 3 + 2]!;
    wCnt[w] = wCnt[w]! + 1;
  }
  for (let w = 0; w < Vw; w++) {
    const c = Math.max(1, wCnt[w]!);
    wPos[w * 3] = wPos[w * 3]! / c;
    wPos[w * 3 + 1] = wPos[w * 3 + 1]! / c;
    wPos[w * 3 + 2] = wPos[w * 3 + 2]! / c;
  }

  const wNrm = new Float32Array(Vw * 3);
  const nbSum = new Float32Array(Vw * 3);
  const nbCnt = new Float32Array(Vw);
  let edgeLenSum = 0;

  for (let t = 0; t < T; t++) {
    const a = invWeld[tris[t * 3]!]!;
    const b = invWeld[tris[t * 3 + 1]!]!;
    const c = invWeld[tris[t * 3 + 2]!]!;
    const ax = wPos[a * 3]!, ay = wPos[a * 3 + 1]!, az = wPos[a * 3 + 2]!;
    const bx = wPos[b * 3]!, by = wPos[b * 3 + 1]!, bz = wPos[b * 3 + 2]!;
    const cx = wPos[c * 3]!, cy = wPos[c * 3 + 1]!, cz = wPos[c * 3 + 2]!;
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    edgeLenSum += Math.hypot(e1x, e1y, e1z);
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    for (const w of [a, b, c]) {
      wNrm[w * 3] = wNrm[w * 3]! + nx;
      wNrm[w * 3 + 1] = wNrm[w * 3 + 1]! + ny;
      wNrm[w * 3 + 2] = wNrm[w * 3 + 2]! + nz;
    }
    const addEdge = (u: number, v: number): void => {
      nbSum[u * 3] = nbSum[u * 3]! + wPos[v * 3]!;
      nbSum[u * 3 + 1] = nbSum[u * 3 + 1]! + wPos[v * 3 + 1]!;
      nbSum[u * 3 + 2] = nbSum[u * 3 + 2]! + wPos[v * 3 + 2]!;
      nbCnt[u] = nbCnt[u]! + 1;
      nbSum[v * 3] = nbSum[v * 3]! + wPos[u * 3]!;
      nbSum[v * 3 + 1] = nbSum[v * 3 + 1]! + wPos[u * 3 + 1]!;
      nbSum[v * 3 + 2] = nbSum[v * 3 + 2]! + wPos[u * 3 + 2]!;
      nbCnt[v] = nbCnt[v]! + 1;
    };
    addEdge(a, b);
    addEdge(b, c);
    addEdge(c, a);
  }

  const meanEdge = Math.max(1e-4, edgeLenSum / T);
  for (let i = 0; i < V; i++) {
    const w = invWeld[i]!;
    const nx = wNrm[w * 3]!, ny = wNrm[w * 3 + 1]!, nz = wNrm[w * 3 + 2]!;
    const nl = Math.max(1e-6, Math.hypot(nx, ny, nz));
    const c = Math.max(1, nbCnt[w]!);
    const lx = wPos[w * 3]! - nbSum[w * 3]! / c;
    const ly = wPos[w * 3 + 1]! - nbSum[w * 3 + 1]! / c;
    const lz = wPos[w * 3 + 2]! - nbSum[w * 3 + 2]! / c;
    const sc = ((lx * nx + ly * ny + lz * nz) / nl) / meanEdge;
    if (Number.isFinite(sc)) {
      wear[i] = Math.min(1, Math.max(0, sc * 1.5));
      dirt[i] = Math.min(1, Math.max(0, -sc * 1.5));
    }
  }
  return { wear, dirt };
}

function buildPropUvContext(
  primMeshes: readonly OprcDecodedMesh[],
  bw: number,
  bh: number
): PropUvIslandContext {
  const islMap = new Int32Array(bw * bh).fill(-1);
  const wearMap = new Float32Array(bw * bh);
  const dirtMap = new Float32Array(bw * bh);
  const uvCov = new Uint8Array(bw * bh);

  if (primMeshes.length === 0) {
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        islMap[y * bw + x] = ((y * 12) / bh | 0) * 12 + ((x * 12) / bw | 0);
      }
    }
    return { bw, bh, islMap, wearMap, dirtMap };
  }

  interface DedupEntry {
    readonly uvs: Float32Array;
    readonly tris: Int32Array;
    readonly wear: Float32Array;
    readonly dirt: Float32Array;
    readonly nComp: number;
    readonly vComp: Int32Array;
  }
  const dedup: DedupEntry[] = [];
  const seen = new Set<string>();
  let maxUvSpan = 0;
  let totalTris = 0;

  for (const dm of primMeshes) {
    const V = dm.positions.length / 3;
    const T = dm.triangles.length / 3;
    if (V === 0 || T === 0) continue;
    let uMin = Infinity, vMin = Infinity, uMax = -Infinity, vMax = -Infinity;
    for (let i = 0; i < V; i++) {
      const u = dm.uvs[i * 2]!, v = dm.uvs[i * 2 + 1]!;
      if (u < uMin) uMin = u; if (v < vMin) vMin = v;
      if (u > uMax) uMax = u; if (v > vMax) vMax = v;
    }
    maxUvSpan = Math.max(maxUvSpan, uMax - uMin, vMax - vMin);
    const sig = `${V}:${T}:${uMin.toFixed(2)}:${vMin.toFixed(2)}:${uMax.toFixed(2)}:${vMax.toFixed(2)}`;
    if (seen.has(sig) && dedup.length >= 2) continue;
    seen.add(sig);

    const { wear, dirt } = computeFastMeshCurvature(dm.positions, dm.triangles);
    let nComp = 1;
    let vComp: Int32Array;
    if (V <= 16000) {
      const cc = extractConnectedComponents(V, dm.triangles);
      nComp = cc.count;
      vComp = cc.comp;
      if (dm.uvIslandPerm && dm.uvIslandPerm.length === nComp) {
        const permComp = new Int32Array(V);
        for (let i = 0; i < V; i++) permComp[i] = dm.uvIslandPerm[vComp[i]!]!;
        vComp = permComp;
      }
    } else {
      vComp = new Int32Array(V);
    }
    dedup.push({ uvs: dm.uvs, tris: dm.triangles, wear, dirt, nComp, vComp });
    totalTris += T;
    if (totalTris > 20000 || dedup.length >= 3) break;
  }

  let rawTotalIslands = 0;
  for (const d of dedup) rawTotalIslands += d.nComp;
  const useGridBuckets = rawTotalIslands > 256 || maxUvSpan > 1.85;
  if (maxUvSpan > 1.65) uvCov.fill(1);

  const mod1 = (x: number): number => ((x % 1) + 1) % 1;
  let islOffset = 0;

  for (const d of dedup) {
    const T = d.tris.length / 3;
    const step = Math.max(1, (T / 3000) | 0);
    for (let t = 0; t < T; t += step) {
      const i0 = d.tris[t * 3]!, i1 = d.tris[t * 3 + 1]!, i2 = d.tris[t * 3 + 2]!;
      const u0 = d.uvs[i0 * 2]!, v0 = d.uvs[i0 * 2 + 1]!;
      const u1 = d.uvs[i1 * 2]!, v1 = d.uvs[i1 * 2 + 1]!;
      const u2 = d.uvs[i2 * 2]!, v2 = d.uvs[i2 * 2 + 1]!;
      const rawSpan = Math.max(
        Math.max(u0, u1, u2) - Math.min(u0, u1, u2),
        Math.max(v0, v1, v2) - Math.min(v0, v1, v2)
      );
      const mu0 = mod1(u0), mv0 = mod1(v0);
      const mu1 = mod1(u1), mv1 = mod1(v1);
      const mu2 = mod1(u2), mv2 = mod1(v2);
      const modSpan = Math.max(
        Math.max(mu0, mu1, mu2) - Math.min(mu0, mu1, mu2),
        Math.max(mv0, mv1, mv2) - Math.min(mv0, mv1, mv2)
      );
      if (modSpan > 0.65 && rawSpan > 1.05) continue;

      const x0 = Math.round(mu0 * (bw - 1)), y0 = Math.round(mv0 * (bh - 1));
      const x1 = Math.round(mu1 * (bw - 1)), y1 = Math.round(mv1 * (bh - 1));
      const x2 = Math.round(mu2 * (bw - 1)), y2 = Math.round(mv2 * (bh - 1));
      const minPx = Math.max(0, Math.min(x0, x1, x2));
      const maxPx = Math.min(bw - 1, Math.max(x0, x1, x2));
      const minPy = Math.max(0, Math.min(y0, y1, y2));
      const maxPy = Math.min(bh - 1, Math.max(y0, y1, y2));

      const cid = useGridBuckets
        ? Math.min(11, (((mv0 + mv1 + mv2) / 3) * 12) | 0) * 12 +
          Math.min(11, (((mu0 + mu1 + mu2) / 3) * 12) | 0)
        : islOffset + d.vComp[i0]!;
      const wv = (d.wear[i0]! + d.wear[i1]! + d.wear[i2]!) / 3;
      const dv = (d.dirt[i0]! + d.dirt[i1]! + d.dirt[i2]!) / 3;

      const denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
      if (denom === 0) {
        const idx = Math.min(bh - 1, Math.max(0, y0)) * bw + Math.min(bw - 1, Math.max(0, x0));
        uvCov[idx] = 1;
        islMap[idx] = cid;
        wearMap[idx] = wv;
        dirtMap[idx] = dv;
        continue;
      }
      const invDen = 1 / denom;
      for (let py = minPy; py <= maxPy; py++) {
        for (let px = minPx; px <= maxPx; px++) {
          const b0 = ((y1 - y2) * (px - x2) + (x2 - x1) * (py - y2)) * invDen;
          const b1 = ((y2 - y0) * (px - x2) + (x0 - x2) * (py - y2)) * invDen;
          const b2 = 1 - b0 - b1;
          if (b0 >= -0.05 && b1 >= -0.05 && b2 >= -0.05) {
            const idx = py * bw + px;
            uvCov[idx] = 1;
            islMap[idx] = cid;
            wearMap[idx] = wv;
            dirtMap[idx] = dv;
          }
        }
      }
    }
    if (!useGridBuckets) islOffset += d.nComp;
  }

  let covSum = 0;
  for (let i = 0; i < uvCov.length; i++) covSum += uvCov[i]!;
  if (covSum < Math.max(16, (bw * bh * 0.02) | 0)) {
    uvCov.fill(1);
    islMap.fill(-1);
  }
  let allNeg = true;
  for (let i = 0; i < islMap.length; i++) {
    if (islMap[i]! >= 0) { allNeg = false; break; }
  }
  if (useGridBuckets || allNeg) {
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        const idx = y * bw + x;
        if (uvCov[idx]! > 0 && islMap[idx]! < 0) {
          islMap[idx] = ((y * 12) / bh | 0) * 12 + ((x * 12) / bw | 0);
        }
      }
    }
  }

  // Remap unique positive island IDs contiguously to 0..K_used-1 matching props_decoder.py:336-342
  let maxId = -1;
  for (let i = 0; i < islMap.length; i++) {
    if (islMap[i]! > maxId) maxId = islMap[i]!;
  }
  if (maxId >= 0) {
    const present = new Uint8Array(maxId + 1);
    for (let i = 0; i < islMap.length; i++) {
      if (islMap[i]! >= 0) present[islMap[i]!] = 1;
    }
    const remap = new Int32Array(maxId + 1).fill(-1);
    let nextId = 0;
    for (let id = 0; id <= maxId; id++) {
      if (present[id]!) remap[id] = nextId++;
    }
    for (let i = 0; i < islMap.length; i++) {
      const v = islMap[i]!;
      islMap[i] = v >= 0 ? remap[v]! : -1;
    }
  } else {
    islMap.fill(0);
  }

  return { bw, bh, islMap, wearMap, dirtMap };
}

interface PackedBaseField {
  readonly words: Uint32Array;
  readonly coarseWords: Uint32Array | null;
  readonly diffuseScale: readonly [number, number, number];
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly scaledGritDiffuse: number;
  readonly scaledWoodAmp: number;
}

interface PackBaseFieldFactors {
  readonly hasDd: boolean;
  readonly hasSpec: boolean;
  readonly baseFactor: readonly [number, number, number];
  readonly specFactor: readonly [number, number, number];
  readonly glossFactor: number;
  /** When true, emit neutral `(rough=1, metal=0)` in ORM so dielectric scalar factors stay shared. */
  readonly forceDielectricUnitOrm?: boolean;
}

function summarizeRawGlossSpec(
  gloss: Float32Array,
  specRgb: Float32Array,
  n: number
): { readonly glossMin: number; readonly glossMax: number; readonly specMaxLin: readonly [number, number, number] } {
  let gMin = 1;
  let gMax = 0;
  let srMax = 0;
  let sgMax = 0;
  let sbMax = 0;
  for (let i = 0; i < n; i++) {
    const g = gloss[i]!;
    if (g < gMin) gMin = g;
    if (g > gMax) gMax = g;
    const sr = srgbByteToLinear(Math.round(specRgb[i * 3]! * 255));
    const sg = srgbByteToLinear(Math.round(specRgb[i * 3 + 1]! * 255));
    const sb = srgbByteToLinear(Math.round(specRgb[i * 3 + 2]! * 255));
    if (sr > srMax) srMax = sr;
    if (sg > sgMax) sgMax = sg;
    if (sb > sbMax) sbMax = sb;
  }
  return { glossMin: gMin, glossMax: gMax, specMaxLin: [srMax, sgMax, sbMax] };
}

/**
 * Analytically pre-filters `Image-GS` 2D anisotropic Gaussians and `SDF-16` 4x4 micro-contours
 * into `bw x bh` sRGB diffuse deltas so `mip >= 2` and tail pages retain crisp signage & menu lettering.
 */
function buildCoarseVectorDiff(
  diffRgb: Float32Array,
  bw: number,
  bh: number,
  logicalW: number,
  logicalH: number,
  splats: readonly DecodedImageGsSplat[],
  sdfLayer: DecodedSdf16Layer | null,
  woodAux: Uint8Array | null
): Float32Array | null {
  if (splats.length === 0 && sdfLayer === null) return null;
  const n = bw * bh;
  const vecDelta = new Float32Array(n);
  const scaleX = logicalW / Math.max(1, bw);
  const scaleY = logicalH / Math.max(1, bh);
  const sigmaF = 0.45 * Math.max(scaleX, scaleY);
  const sigmaF2 = sigmaF * sigmaF;

  for (let s = 0; s < splats.length; s++) {
    const sp = splats[s]!;
    const invSu = Math.hypot(sp.cosOverSu, sp.sinOverSu);
    if (invSu <= 1e-6) continue;
    const su = 1 / invSu;
    const sv = su / Math.max(1e-4, sp.suOverSv);
    const ct = sp.cosOverSu * su;
    const st = sp.sinOverSu * su;

    // Exact Gaussian pre-filter convolution: sigma' = sqrt(sigma^2 + sigma_f^2), energy-conserving gain.
    const suEff = Math.sqrt(su * su + sigmaF2);
    const svEff = Math.sqrt(sv * sv + sigmaF2);
    const ampEff = sp.amp * ((su * sv) / (suEff * svEff));
    if (Math.abs(ampEff) < 1e-4) continue;

    const radPx = Math.max(suEff, svEff) * 2.8;
    const bx0 = Math.max(0, Math.floor((sp.mx - radPx) / scaleX));
    const bx1 = Math.min(bw - 1, Math.ceil((sp.mx + radPx) / scaleX));
    const by0 = Math.max(0, Math.floor((sp.my - radPx) / scaleY));
    const by1 = Math.min(bh - 1, Math.ceil((sp.my + radPx) / scaleY));
    const invSuEff = 1 / suEff;
    const invSvEff = 1 / svEff;

    for (let by = by0; by <= by1; by++) {
      const ddy = (by + 0.5) * scaleY - sp.my;
      for (let bx = bx0; bx <= bx1; bx++) {
        const ddx = (bx + 0.5) * scaleX - sp.mx;
        const u = (ddx * ct + ddy * st) * invSuEff;
        const v = (-ddx * st + ddy * ct) * invSvEff;
        const r2 = u * u + v * v;
        if (r2 < 9.0) {
          vecDelta[by * bw + bx] = vecDelta[by * bw + bx]! + ampEff * Math.exp(-0.5 * r2);
        }
      }
    }
  }

  if (sdfLayer) {
    // Average each active 4x4 SDF-16 cell into its owning coarse texel
    const atomMeans = new Float32Array(16);
    const cbBytes = new Int8Array(sdfLayer.codebookWords.buffer, sdfLayer.codebookWords.byteOffset, 256);
    for (let a = 0; a < 16; a++) {
      let sum = 0;
      for (let k = 0; k < 16; k++) sum += cbBytes[a * 16 + k]! / 127;
      atomMeans[a] = sum / 16;
    }
    const lv8 = new Float32Array(8);
    for (let j = 0; j < 4; j++) {
      const w = sdfLayer.codebookWords[64 + j]!;
      lv8[j * 2] = f16ExpLut[w & 0xffff]!;
      lv8[j * 2 + 1] = f16ExpLut[(w >>> 16) & 0xffff]!;
    }
    const cellsPerBx = Math.max(1, sdfLayer.gw / bw);
    const cellsPerBy = Math.max(1, sdfLayer.gh / bh);
    const invCellsPerTexel = 1 / (cellsPerBx * cellsPerBy);
    for (let cy = 0; cy < sdfLayer.gh; cy++) {
      const by = Math.min(bh - 1, Math.floor((cy * bh) / sdfLayer.gh));
      for (let cx = 0; cx < sdfLayer.gw; cx++) {
        const cIdx = cy * sdfLayer.gw + cx;
        if (!sdfLayer.activeMask[cIdx]!) continue;
        const tok = sdfLayer.cellTokens[cIdx]!;
        const atom = (tok >>> 4) & 15;
        const sign = (tok >>> 3) & 1 ? -1 : 1;
        const lv = lv8[tok & 7]!;
        const bx = Math.min(bw - 1, Math.floor((cx * bw) / sdfLayer.gw));
        vecDelta[by * bw + bx] = vecDelta[by * bw + bx]! + sign * lv * atomMeans[atom]! * invCellsPerTexel;
      }
    }
  }

  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const isWood = woodAux !== null && woodAux[i]! >= 46;
    const d = isWood ? 0 : vecDelta[i]!;
    out[i * 3] = Math.min(1, Math.max(0, diffRgb[i * 3]! + d));
    out[i * 3 + 1] = Math.min(1, Math.max(0, diffRgb[i * 3 + 1]! + d));
    out[i * 3 + 2] = Math.min(1, Math.max(0, diffRgb[i * 3 + 2]! + d));
  }
  return out;
}

/**
 * Encodes one 4x4 sRGB RGB block to BC7 Mode 6 (16 B = 4x u32) matching `oprc_encode_bc7_mode6_rgba`.
 * Preserves exact `[0, 0, 0]` black on unlit pixels (p-bit ignores constant alpha=255 LSB).
 */
function encodeBc7Mode6RgbBlock(
  r16: Float32Array,
  g16: Float32Array,
  b16: Float32Array,
  outWords: Uint32Array,
  wordOffset: number
): void {
  let minR = 1, minG = 1, minB = 1;
  let maxR = 0, maxG = 0, maxB = 0;
  for (let i = 0; i < 16; i++) {
    const r = r16[i]!, g = g16[i]!, b = b16[i]!;
    if (r < minR) minR = r; if (r > maxR) maxR = r;
    if (g < minG) minG = g; if (g > maxG) maxG = g;
    if (b < minB) minB = b; if (b > maxB) maxB = b;
  }
  const dr = maxR - minR, dg = maxG - minG, db = maxB - minB;
  const dLen2 = Math.max(dr * dr + dg * dg + db * db, 1e-6);

  const e0x = Math.min(255, Math.max(0, Math.round(minR * 255)));
  const e0y = Math.min(255, Math.max(0, Math.round(minG * 255)));
  const e0z = Math.min(255, Math.max(0, Math.round(minB * 255)));
  const e1x = Math.min(255, Math.max(0, Math.round(maxR * 255)));
  const e1y = Math.min(255, Math.max(0, Math.round(maxG * 255)));
  const e1z = Math.min(255, Math.max(0, Math.round(maxB * 255)));

  let pb0 = (e0x & 1) + (e0y & 1) + (e0z & 1) >= 2 ? 1 : 0;
  let pb1 = (e1x & 1) + (e1y & 1) + (e1z & 1) >= 2 ? 1 : 0;
  let q0x = e0x >>> 1, q0y = e0y >>> 1, q0z = e0z >>> 1;
  let q1x = e1x >>> 1, q1y = e1y >>> 1, q1z = e1z >>> 1;

  const idx = bc7IdxScratch;
  for (let i = 0; i < 16; i++) {
    const t = Math.min(
      1,
      Math.max(0, ((r16[i]! - minR) * dr + (g16[i]! - minG) * dg + (b16[i]! - minB) * db) / dLen2)
    );
    idx[i] = Math.min(15, Math.max(0, Math.round(t * 15)));
  }
  if (idx[0]! >= 8) {
    let t = q0x; q0x = q1x; q1x = t;
    t = q0y; q0y = q1y; q1y = t;
    t = q0z; q0z = q1z; q1z = t;
    t = pb0; pb0 = pb1; pb1 = t;
    for (let i = 0; i < 16; i++) idx[i] = 15 - idx[i]!;
  }

  const w0 = (64 | (q0x << 7) | (q1x << 14) | (q0y << 21) | ((q1y & 15) << 28)) >>> 0;
  const w1 = ((q1y >>> 4) | (q0z << 3) | (q1z << 10) | (127 << 17) | (127 << 24) | (pb0 << 31)) >>> 0;
  let w2 = (pb1 | ((idx[0]! & 7) << 1)) >>> 0;
  for (let i = 1; i < 8; i++) {
    w2 = (w2 | ((idx[i]! & 15) << (4 * i))) >>> 0;
  }
  let w3 = 0;
  for (let i = 0; i < 8; i++) {
    w3 = (w3 | ((idx[8 + i]! & 15) << (4 * i))) >>> 0;
  }
  outWords[wordOffset] = w0;
  outWords[wordOffset + 1] = w1;
  outWords[wordOffset + 2] = w2;
  outWords[wordOffset + 3] = w3;
}

const bc7IdxScratch = new Uint8Array(16);
const bc7R16 = new Float32Array(16);
const bc7G16 = new Float32Array(16);
const bc7B16 = new Float32Array(16);

/**
 * Encodes a spatial sRGB emissive field (`bw x bh x 3`) into a zero-decode 128x128 2-page `bc-page`
 * (`mip 0` + packed `tail` mips `1..7`) that `TextureResidency` promotes directly to resident BC7-RGB.
 */
function buildEmissiveBc7Pages(
  emiRgb: Float32Array,
  bw: number,
  bh: number
): { readonly mip0Bytes: Uint8Array; readonly tailBytes: Uint8Array } {
  const dim = 128;
  // Build full 8-level sRGB mip pyramid (128, 64, 32, 16, 8, 4, 2, 1) with linear-space box downsampling.
  const mips: Float32Array[] = new Array(8);
  mips[0] = bw === dim && bh === dim ? emiRgb : resizeBilinear3(emiRgb, bw, bh, dim, dim);
  for (let m = 1; m < 8; m++) {
    const pw = dim >>> (m - 1);
    const nw = dim >>> m;
    const prev = mips[m - 1]!;
    const next = new Float32Array(nw * nw * 3);
    for (let y = 0; y < nw; y++) {
      for (let x = 0; x < nw; x++) {
        let lr = 0, lg = 0, lb = 0;
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const p = ((y * 2 + dy) * pw + (x * 2 + dx)) * 3;
            lr += srgbByteToLinear(Math.round(prev[p]! * 255));
            lg += srgbByteToLinear(Math.round(prev[p + 1]! * 255));
            lb += srgbByteToLinear(Math.round(prev[p + 2]! * 255));
          }
        }
        const d = (y * nw + x) * 3;
        next[d] = linearToSrgbByte(lr * 0.25) / 255;
        next[d + 1] = linearToSrgbByte(lg * 0.25) / 255;
        next[d + 2] = linearToSrgbByte(lb * 0.25) / 255;
      }
    }
    mips[m] = next;
  }

  const sampleMip = (src: Float32Array, mw: number, mx: number, my: number): [number, number, number] => {
    const wx = ((mx % mw) + mw) % mw;
    const wy = ((my % mw) + mw) % mw;
    const i = (wy * mw + wx) * 3;
    return [src[i]!, src[i + 1]!, src[i + 2]!];
  };

  // Mip 0: 144x144 (36x36 BC7 blocks) with 8-px repeat gutter
  const mip0Bytes = new Uint8Array(36 * 36 * 16);
  const mip0Words = new Uint32Array(mip0Bytes.buffer);
  const m0 = mips[0]!;
  for (let by = 0; by < 36; by++) {
    for (let bx = 0; bx < 36; bx++) {
      for (let dy = 0; dy < 4; dy++) {
        for (let dx = 0; dx < 4; dx++) {
          const k = dy * 4 + dx;
          const [r, g, b] = sampleMip(m0, dim, bx * 4 + dx - IMAGE_PAGE_GUTTER, by * 4 + dy - IMAGE_PAGE_GUTTER);
          bc7R16[k] = r;
          bc7G16[k] = g;
          bc7B16[k] = b;
        }
      }
      encodeBc7Mode6RgbBlock(bc7R16, bc7G16, bc7B16, mip0Words, (by * 36 + bx) * 4);
    }
  }

  // Packed tail page (mip 1..7 at IMAGE_TAIL_ORIGINS[0..6])
  const tailBytes = new Uint8Array(36 * 36 * 16);
  const tailWords = new Uint32Array(tailBytes.buffer);
  for (let m = 1; m < 8; m++) {
    const origin = IMAGE_TAIL_ORIGINS[m - 1]!;
    const mw = dim >>> m;
    const pw = Math.ceil((mw + 16) / 4) * 4;
    const bx0 = origin[0] >>> 2;
    const by0 = origin[1] >>> 2;
    const bCols = pw >>> 2;
    const src = mips[m]!;
    for (let lby = 0; lby < bCols; lby++) {
      for (let lbx = 0; lbx < bCols; lbx++) {
        const gbx = bx0 + lbx;
        const gby = by0 + lby;
        if (gbx >= 36 || gby >= 36) continue;
        for (let dy = 0; dy < 4; dy++) {
          for (let dx = 0; dx < 4; dx++) {
            const k = dy * 4 + dx;
            const [r, g, b] = sampleMip(src, mw, lbx * 4 + dx - IMAGE_PAGE_GUTTER, lby * 4 + dy - IMAGE_PAGE_GUTTER);
            bc7R16[k] = r;
            bc7G16[k] = g;
            bc7B16[k] = b;
          }
        }
        encodeBc7Mode6RgbBlock(bc7R16, bc7G16, bc7B16, tailWords, (gby * 36 + gbx) * 4);
      }
    }
  }

  return { mip0Bytes, tailBytes };
}

function packBaseFieldWords(
  bw: number,
  bh: number,
  diffRgb: Float32Array,
  coarseDiffRgb: Float32Array | null,
  nxArr: Float32Array,
  nyArr: Float32Array,
  glossArr: Float32Array,
  specRgb: Float32Array,
  auxArr: Uint8Array | null,
  gritDiffuse: number,
  woodAmp: number,
  allowDiffuseScale: boolean,
  factors: PackBaseFieldFactors
): PackedBaseField {
  const n = bw * bh;
  const linRgb = new Float32Array(n * 3);
  const roughLin = new Float32Array(n);
  const metalLin = new Float32Array(n);
  const bf0 = factors.baseFactor[0], bf1 = factors.baseFactor[1], bf2 = factors.baseFactor[2];
  const sf0 = factors.specFactor[0], sf1 = factors.specFactor[1], sf2 = factors.specFactor[2];
  const gf = factors.glossFactor;
  const hasDd = factors.hasDd;
  const hasSpec = factors.hasSpec;
  const unitOrm = factors.forceDielectricUnitOrm === true;

  let maxBr = 0;
  let maxBg = 0;
  let maxBb = 0;
  let maxRough = 0.04;
  let maxMetal = 0;

  for (let i = 0; i < n; i++) {
    // Stage 2/4 `diffRgb` and `specRgb` in `.oprc` were authored directly from DDS texture values (sRGB space for albedo/spec!)
    const drLin = srgbByteToLinear(Math.round(diffRgb[i * 3]! * 255)) * bf0;
    const dgLin = srgbByteToLinear(Math.round(diffRgb[i * 3 + 1]! * 255)) * bf1;
    const dbLin = srgbByteToLinear(Math.round(diffRgb[i * 3 + 2]! * 255)) * bf2;
    const srLin = hasSpec ? srgbByteToLinear(Math.round(specRgb[i * 3]! * 255)) * sf0 : sf0;
    const sgLin = hasSpec ? srgbByteToLinear(Math.round(specRgb[i * 3 + 1]! * 255)) * sf1 : sf1;
    const sbLin = hasSpec ? srgbByteToLinear(Math.round(specRgb[i * 3 + 2]! * 255)) * sf2 : sf2;
    const gEff = (hasDd ? glossArr[i]! : 1.0) * gf;

    const [br, bg, bb, rough, metal] = specGlossToMetalRough(
      drLin, dgLin, dbLin, srLin, sgLin, sbLin, gEff
    );
    linRgb[i * 3] = br;
    linRgb[i * 3 + 1] = bg;
    linRgb[i * 3 + 2] = bb;
    roughLin[i] = rough;
    metalLin[i] = metal;
    if (br > maxBr) maxBr = br;
    if (bg > maxBg) maxBg = bg;
    if (bb > maxBb) maxBb = bb;
    if (rough > maxRough) maxRough = rough;
    if (metal > maxMetal) maxMetal = metal;
  }

  // Factorize StandardMaterial scalar factors (`diffuse_color`, `roughness_factor`, `metallic_factor`)
  // so `NativeSurface` on-screen shading (`factor * texel`) remains invariant while M3 off-screen `CWBVH-8`
  // multi-bounce GI `surfaceSummary` (`diffuse_color * (1 - metallic_factor)`) gets accurate dielectric bounce.
  const metallicFactor = unitOrm || maxMetal <= 0.06 ? 0 : Math.min(1, maxMetal);
  const roughnessFactor = unitOrm ? 1 : Math.min(1, Math.max(0.04, maxRough));

  let scaleR = 1;
  let scaleG = 1;
  let scaleB = 1;
  let scaledGritDiffuse = gritDiffuse;
  let scaledWoodAmp = woodAmp;
  if (allowDiffuseScale) {
    const meanPeak = Math.min(1, Math.max(0.14, (maxBr + maxBg + maxBb) / 3 + 0.04));
    const gritGain = Math.min(2.2, Math.max(1, Math.pow(meanPeak, -1 / 2.2)));
    const woodGain = Math.min(3.5, Math.max(1, 1 / meanPeak));
    scaledGritDiffuse = gritDiffuse * gritGain;
    scaledWoodAmp = woodAmp * woodGain;
    const maxSrgbNormAllowed = Math.max(0.55, 1 - scaledGritDiffuse * 0.85);
    const maxLinNormAllowed = Math.max(
      0.25,
      srgbByteToLinear(Math.round(maxSrgbNormAllowed * 255)) - scaledWoodAmp * 0.92
    );
    const rawR = maxBr / maxLinNormAllowed;
    const rawG = maxBg / maxLinNormAllowed;
    const rawB = maxBb / maxLinNormAllowed;
    const maxRaw = Math.min(1, Math.max(0.12, rawR, rawG, rawB));
    scaleR = Math.min(1, Math.max(0.10, rawR, maxRaw * 0.25));
    scaleG = Math.min(1, Math.max(0.10, rawG, maxRaw * 0.25));
    scaleB = Math.min(1, Math.max(0.10, rawB, maxRaw * 0.25));
  }

  const words = new Uint32Array(n * 2);
  for (let i = 0; i < n; i++) {
    const br = Math.min(1, Math.max(0, linRgb[i * 3]! / scaleR));
    const bg = Math.min(1, Math.max(0, linRgb[i * 3 + 1]! / scaleG));
    const bb = Math.min(1, Math.max(0, linRgb[i * 3 + 2]! / scaleB));
    const r8 = linearToSrgbByte(br);
    const g8 = linearToSrgbByte(bg);
    const b8 = linearToSrgbByte(bb);
    const a8 = auxArr ? auxArr[i]! : 255;

    const nx8 = Math.min(255, Math.max(0, Math.round((Math.min(0.96, Math.max(-0.96, nxArr[i]!)) * 0.5 + 0.5) * 255)));
    const ny8 = Math.min(255, Math.max(0, Math.round((Math.min(0.96, Math.max(-0.96, nyArr[i]!)) * 0.5 + 0.5) * 255)));
    const roughNorm = unitOrm ? 1 : Math.min(1, Math.max(0.04, roughLin[i]! / roughnessFactor));
    const rough8 = unitOrm ? 255 : Math.min(255, Math.max(10, Math.round(roughNorm * 255)));
    const metal8 =
      metallicFactor <= 0
        ? 0
        : Math.min(255, Math.max(0, Math.round((metalLin[i]! / metallicFactor) * 255)));

    words[i * 2] = (r8 | (g8 << 8) | (b8 << 16) | (a8 << 24)) >>> 0;
    words[i * 2 + 1] = (nx8 | (ny8 << 8) | (rough8 << 16) | (metal8 << 24)) >>> 0;
  }

  let coarseWords: Uint32Array | null = null;
  if (coarseDiffRgb) {
    coarseWords = new Uint32Array(n * 2);
    for (let i = 0; i < n; i++) {
      const drLin = srgbByteToLinear(Math.round(coarseDiffRgb[i * 3]! * 255)) * bf0;
      const dgLin = srgbByteToLinear(Math.round(coarseDiffRgb[i * 3 + 1]! * 255)) * bf1;
      const dbLin = srgbByteToLinear(Math.round(coarseDiffRgb[i * 3 + 2]! * 255)) * bf2;
      const srLin = hasSpec ? srgbByteToLinear(Math.round(specRgb[i * 3]! * 255)) * sf0 : sf0;
      const sgLin = hasSpec ? srgbByteToLinear(Math.round(specRgb[i * 3 + 1]! * 255)) * sf1 : sf1;
      const sbLin = hasSpec ? srgbByteToLinear(Math.round(specRgb[i * 3 + 2]! * 255)) * sf2 : sf2;
      const gEff = (hasDd ? glossArr[i]! : 1.0) * gf;
      const [brRaw, bgRaw, bbRaw] = specGlossToMetalRough(drLin, dgLin, dbLin, srLin, sgLin, sbLin, gEff);
      const r8 = linearToSrgbByte(Math.min(1, Math.max(0, brRaw / scaleR)));
      const g8 = linearToSrgbByte(Math.min(1, Math.max(0, bgRaw / scaleG)));
      const b8 = linearToSrgbByte(Math.min(1, Math.max(0, bbRaw / scaleB)));
      const a8 = auxArr ? auxArr[i]! : 255;
      coarseWords[i * 2] = (r8 | (g8 << 8) | (b8 << 16) | (a8 << 24)) >>> 0;
      coarseWords[i * 2 + 1] = words[i * 2 + 1]!;
    }
  }

  return {
    words,
    coarseWords,
    diffuseScale: [scaleR, scaleG, scaleB],
    roughnessFactor,
    metallicFactor,
    scaledGritDiffuse,
    scaledWoodAmp
  };
}

function unpackAuxGlossSpec(
  raw: Uint8Array,
  pos: number,
  chFlags: number,
  bw: number,
  bh: number,
  stepGs: number,
  mapFn1?: (tile: Float32Array, tw: number, th: number) => Float32Array,
  mapFn3?: (tile: Float32Array, tw: number, th: number) => Float32Array
): { readonly gloss: Float32Array; readonly spec: Float32Array; readonly nextPos: number } {
  const means = readF16Array(raw, pos, 4);
  pos += 8;
  const n = bw * bh;
  let gloss: Float32Array = new Float32Array(n).fill(Math.min(1, Math.max(0, means[0]!)));
  let spec: Float32Array = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    spec[i * 3] = means[1]!;
    spec[i * 3 + 1] = means[2]!;
    spec[i * 3 + 2] = means[3]!;
  }

  if (chFlags & CHF_GLOSS_VAR) {
    const gCdf = readF16Array(raw, pos, 17); pos += 34;
    const u = unpackSparseIntGrid(raw, pos); pos = u.nextPos;
    const gTile = dct8DecodePlane(u.grid.planes[0]!, u.grid.H, u.grid.W, stepGs);
    gloss = mapFn1 ? mapFn1(gTile, u.grid.W, u.grid.H) : resizeBilinear1(gTile, u.grid.W, u.grid.H, bw, bh);
    matchCdf17InPlace(gloss, gCdf);
    for (let i = 0; i < n; i++) gloss[i] = Math.min(1, Math.max(0, gloss[i]!));
  }

  if (chFlags & CHF_SPEC_VAR) {
    const sCdf = readF16Array(raw, pos, 17); pos += 34;
    if (chFlags & CHF_SPEC_COLOR) {
      const uY = unpackSparseIntGrid(raw, pos); pos = uY.nextPos;
      const uC = unpackSparseIntGrid(raw, pos); pos = uC.nextPos;
      const spTile = ycocgToRgb(
        dct8DecodePlane(uY.grid.planes[0]!, uY.grid.H, uY.grid.W, stepGs),
        uY.grid.H,
        uY.grid.W,
        dct8DecodePlane(uC.grid.planes[0]!, uC.grid.H, uC.grid.W, stepGs),
        uC.grid.H,
        uC.grid.W,
        dct8DecodePlane(uC.grid.planes[1]!, uC.grid.H, uC.grid.W, stepGs)
      );
      spec = mapFn3 ? mapFn3(spTile, uY.grid.W, uY.grid.H) : resizeBilinear3(spTile, uY.grid.W, uY.grid.H, bw, bh);
      const curL = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        curL[i] = Math.max(1e-4, 0.25 * spec[i * 3]! + 0.50 * spec[i * 3 + 1]! + 0.25 * spec[i * 3 + 2]!);
      }
      const tgtL = curL.slice();
      matchCdf17InPlace(tgtL, sCdf);
      for (let i = 0; i < n; i++) {
        const gain = tgtL[i]! / curL[i]!;
        spec[i * 3] = Math.min(1, Math.max(0, spec[i * 3]! * gain));
        spec[i * 3 + 1] = Math.min(1, Math.max(0, spec[i * 3 + 1]! * gain));
        spec[i * 3 + 2] = Math.min(1, Math.max(0, spec[i * 3 + 2]! * gain));
      }
    } else {
      const uL = unpackSparseIntGrid(raw, pos); pos = uL.nextPos;
      const slTile = dct8DecodePlane(uL.grid.planes[0]!, uL.grid.H, uL.grid.W, stepGs);
      const slHi = mapFn1 ? mapFn1(slTile, uL.grid.W, uL.grid.H) : resizeBilinear1(slTile, uL.grid.W, uL.grid.H, bw, bh);
      matchCdf17InPlace(slHi, sCdf);
      const meanSpec = Math.max(1e-4, (means[1]! + means[2]! + means[3]!) / 3);
      const tr = means[1]! / meanSpec;
      const tg = means[2]! / meanSpec;
      const tb = means[3]! / meanSpec;
      for (let i = 0; i < n; i++) {
        const l = Math.min(1, Math.max(0, slHi[i]!));
        spec[i * 3] = Math.min(1, Math.max(0, l * tr));
        spec[i * 3 + 1] = Math.min(1, Math.max(0, l * tg));
        spec[i * 3 + 2] = Math.min(1, Math.max(0, l * tb));
      }
    }
  }

  return { gloss, spec, nextPos: pos };
}

function decodeTilingBase(raw: Uint8Array, maxLogicalDim: number): DecodedRawProceduralPacket {
  const magic = String.fromCharCode(raw[0]!, raw[1]!, raw[2]!, raw[3]!);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);

  if (magic === "OP2C") {
    const He = view.getUint16(4, true);
    const We = view.getUint16(6, true);
    const chFlags = view.getUint16(10, true);
    const stY = view.getFloat32(12, true);
    const stN = view.getFloat32(16, true);
    const stGs = view.getFloat32(20, true);
    const gritD = view.getFloat32(24, true);
    const gritN = view.getFloat32(28, true);
    const nGain = view.getFloat32(32, true);
    let pos = 36;
    const dMean = readF16Array(raw, pos, 3); pos += 6;
    const nxCdf = readF16Array(raw, pos, 17); pos += 34;
    const nyCdf = readF16Array(raw, pos, 17); pos += 34;
    const mq = new Float32Array(16 * 16 * 3);
    for (let i = 0; i < mq.length; i++) mq[i] = ((raw[pos + i]! << 24) >> 24) * 0.003;
    pos += 768;

    const uY = unpackSparseIntGrid(raw, pos); pos = uY.nextPos;
    const uC = unpackSparseIntGrid(raw, pos); pos = uC.nextPos;
    const uN = unpackSparseIntGrid(raw, pos); pos = uN.nextPos;

    const bw = Math.min(128, We);
    const bh = Math.min(128, He);
    const n = bw * bh;
    const ph = Math.max(16, bh >> 1);
    const pw = Math.max(16, bw >> 1);

    const stoch1 = (tile: Float32Array, tw: number, th: number, flipSignX = false): Float32Array => {
      const hi = resizeBilinear1(tile, tw, th, pw, ph);
      const out = new Float32Array(n);
      const rng = new SplitMixRng(404);
      for (let y0 = 0; y0 < bh; y0 += ph) {
        const ht = Math.min(ph, bh - y0);
        const xs = rng.nextInt(pw);
        const odd = (((y0 / ph) | 0) & 1) === 1;
        for (let dy = 0; dy < ht; dy++) {
          for (let x = 0; x < bw; x++) {
            const sx = odd ? bw - 1 - x : x;
            const tx = (sx + xs) % pw;
            let val = hi[dy * pw + tx]!;
            if (odd && flipSignX) val = -val;
            out[(y0 + dy) * bw + x] = val;
          }
        }
      }
      return out;
    };
    const stoch3 = (tile: Float32Array, tw: number, th: number): Float32Array => {
      const hi = resizeBilinear3(tile, tw, th, pw, ph);
      const out = new Float32Array(n * 3);
      const rng = new SplitMixRng(404);
      for (let y0 = 0; y0 < bh; y0 += ph) {
        const ht = Math.min(ph, bh - y0);
        const xs = rng.nextInt(pw);
        const odd = (((y0 / ph) | 0) & 1) === 1;
        for (let dy = 0; dy < ht; dy++) {
          for (let x = 0; x < bw; x++) {
            const sx = odd ? bw - 1 - x : x;
            const tx = (sx + xs) % pw;
            const src = (dy * pw + tx) * 3;
            const dst = ((y0 + dy) * bw + x) * 3;
            out[dst] = hi[src]!;
            out[dst + 1] = hi[src + 1]!;
            out[dst + 2] = hi[src + 2]!;
          }
        }
      }
      return out;
    };

    let diff: Float32Array;
    if (uY.grid.H > 8) {
      const dTile = ycocgToRgb(
        dct8DecodePlane(uY.grid.planes[0]!, uY.grid.H, uY.grid.W, stY),
        uY.grid.H,
        uY.grid.W,
        dct8DecodePlane(uC.grid.planes[0]!, uC.grid.H, uC.grid.W, stY),
        uC.grid.H,
        uC.grid.W,
        dct8DecodePlane(uC.grid.planes[1]!, uC.grid.H, uC.grid.W, stY)
      );
      diff = stoch3(dTile, uY.grid.W, uY.grid.H);
    } else {
      diff = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        diff[i * 3] = dMean[0]!;
        diff[i * 3 + 1] = dMean[1]!;
        diff[i * 3 + 2] = dMean[2]!;
      }
    }
    const mqHi = resizeBilinear3(mq, 16, 16, bw, bh);
    for (let i = 0; i < n * 3; i++) {
      diff[i] = Math.min(1, Math.max(0, diff[i]! + mqHi[i]!));
    }

    let nx: Float32Array;
    let ny: Float32Array;
    if (uN.grid.H > 8) {
      nx = stoch1(dct8DecodePlane(uN.grid.planes[0]!, uN.grid.H, uN.grid.W, stN), uN.grid.W, uN.grid.H, true);
      ny = stoch1(dct8DecodePlane(uN.grid.planes[1]!, uN.grid.H, uN.grid.W, stN), uN.grid.W, uN.grid.H, false);
      matchCdf17InPlace(nx, nxCdf);
      matchCdf17InPlace(ny, nyCdf);
    } else {
      nx = new Float32Array(n);
      ny = new Float32Array(n);
    }

    const aux = unpackAuxGlossSpec(raw, pos, chFlags, bw, bh, stGs, stoch1, stoch3);
    const stats = summarizeRawGlossSpec(aux.gloss, aux.spec, n);
    return {
      logicalW: Math.min(maxLogicalDim, We),
      logicalH: Math.min(maxLogicalDim, He),
      baseW: bw,
      baseH: bh,
      chFlags,
      diffRgb: diff,
      coarseDiffRgb: null,
      nx,
      ny,
      gloss: aux.gloss,
      specRgb: aux.spec,
      auxBytes: null,
      hasAlpha: false,
      hasWood: false,
      alphaField: null,
      emissiveField: null,
      gritDiffuse: gritD,
      gritNormal: gritN * 0.8,
      woodAmp: 0,
      normalGain: nGain,
      allowDiffuseScale: true,
      splats: [],
      sdfLayer: null,
      sdfScaleX: 1,
      sdfScaleY: 1,
      ...stats
    };
  }

  if (magic === "OP2T") {
    const He = view.getUint16(4, true);
    const We = view.getUint16(6, true);
    const lProf = view.getUint16(10, true);
    const axis = raw[12]!;
    const chFlags = raw[13]!;
    const profStep = view.getFloat32(14, true);
    const stRes = view.getFloat32(18, true);
    const gritD = view.getFloat32(22, true);
    const nGain = view.getFloat32(26, true);
    let pos = 30;
    const nxCdf = readF16Array(raw, pos, 17); pos += 34;
    const nyCdf = readF16Array(raw, pos, 17); pos += 34;

    const prof1d = new Float32Array(lProf * 9);
    for (let c = 0; c < 9; c++) {
      let acc = 0;
      for (let l = 0; l < lProf; l++) {
        acc += view.getInt16(pos + (c * lProf + l) * 2, true);
        prof1d[l * 9 + c] = acc * profStep;
      }
    }
    pos += 18 * lProf;

    const uRd = unpackSparseIntGrid(raw, pos); pos = uRd.nextPos;
    const uRn = unpackSparseIntGrid(raw, pos); pos = uRn.nextPos;
    const uRgs = unpackSparseIntGrid(raw, pos);

    const bw = Math.min(128, We);
    const bh = Math.min(128, He);
    const n = bw * bh;

    const rd0 = resizeBilinear1(dct8DecodePlane(uRd.grid.planes[0]!, uRd.grid.H, uRd.grid.W, stRes), uRd.grid.W, uRd.grid.H, bw, bh);
    const rd1 = resizeBilinear1(dct8DecodePlane(uRd.grid.planes[1]!, uRd.grid.H, uRd.grid.W, stRes), uRd.grid.W, uRd.grid.H, bw, bh);
    const rd2 = resizeBilinear1(dct8DecodePlane(uRd.grid.planes[2]!, uRd.grid.H, uRd.grid.W, stRes), uRd.grid.W, uRd.grid.H, bw, bh);
    const rn0 = resizeBilinear1(dct8DecodePlane(uRn.grid.planes[0]!, uRn.grid.H, uRn.grid.W, stRes * 1.6), uRn.grid.W, uRn.grid.H, bw, bh);
    const rn1 = resizeBilinear1(dct8DecodePlane(uRn.grid.planes[1]!, uRn.grid.H, uRn.grid.W, stRes * 1.6), uRn.grid.W, uRn.grid.H, bw, bh);

    const hasRgs = uRgs.grid.H > 8;
    const rgs0 = hasRgs ? resizeBilinear1(dct8DecodePlane(uRgs.grid.planes[0]!, uRgs.grid.H, uRgs.grid.W, stRes * 1.4), uRgs.grid.W, uRgs.grid.H, bw, bh) : null;
    const rgs1 = hasRgs ? resizeBilinear1(dct8DecodePlane(uRgs.grid.planes[1]!, uRgs.grid.H, uRgs.grid.W, stRes * 1.4), uRgs.grid.W, uRgs.grid.H, bw, bh) : null;
    const rgs2 = hasRgs ? resizeBilinear1(dct8DecodePlane(uRgs.grid.planes[2]!, uRgs.grid.H, uRgs.grid.W, stRes * 1.4), uRgs.grid.W, uRgs.grid.H, bw, bh) : null;
    const rgs3 = hasRgs ? resizeBilinear1(dct8DecodePlane(uRgs.grid.planes[3]!, uRgs.grid.H, uRgs.grid.W, stRes * 1.4), uRgs.grid.W, uRgs.grid.H, bw, bh) : null;

    const diff = new Float32Array(n * 3);
    const nx = new Float32Array(n);
    const ny = new Float32Array(n);
    const gloss = new Float32Array(n);
    const spec = new Float32Array(n * 3);

    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        const idx = y * bw + x;
        const pIdx = axis === 0 ? Math.min(lProf - 1, Math.floor((y / bh) * lProf)) : Math.min(lProf - 1, Math.floor((x / bw) * lProf));
        const pBase = pIdx * 9;
        diff[idx * 3] = Math.min(1, Math.max(0, prof1d[pBase]! + rd0[idx]!));
        diff[idx * 3 + 1] = Math.min(1, Math.max(0, prof1d[pBase + 1]! + rd1[idx]!));
        diff[idx * 3 + 2] = Math.min(1, Math.max(0, prof1d[pBase + 2]! + rd2[idx]!));
        nx[idx] = prof1d[pBase + 3]! + rn0[idx]!;
        ny[idx] = prof1d[pBase + 4]! + rn1[idx]!;
        gloss[idx] = Math.min(1, Math.max(0, prof1d[pBase + 5]! + (rgs0 ? rgs0[idx]! : 0)));
        spec[idx * 3] = Math.min(1, Math.max(0, prof1d[pBase + 6]! + (rgs1 ? rgs1[idx]! : 0)));
        spec[idx * 3 + 1] = Math.min(1, Math.max(0, prof1d[pBase + 7]! + (rgs2 ? rgs2[idx]! : 0)));
        spec[idx * 3 + 2] = Math.min(1, Math.max(0, prof1d[pBase + 8]! + (rgs3 ? rgs3[idx]! : 0)));
      }
    }
    matchCdf17InPlace(nx, nxCdf);
    matchCdf17InPlace(ny, nyCdf);

    const stats = summarizeRawGlossSpec(gloss, spec, n);
    return {
      logicalW: Math.min(maxLogicalDim, We),
      logicalH: Math.min(maxLogicalDim, He),
      baseW: bw,
      baseH: bh,
      chFlags,
      diffRgb: diff,
      coarseDiffRgb: null,
      nx,
      ny,
      gloss,
      specRgb: spec,
      auxBytes: null,
      hasAlpha: false,
      hasWood: false,
      alphaField: null,
      emissiveField: null,
      gritDiffuse: gritD * 0.88,
      gritNormal: gritD * 0.35,
      woodAmp: 0,
      normalGain: nGain,
      allowDiffuseScale: true,
      splats: [],
      sdfLayer: null,
      sdfScaleX: 1,
      sdfScaleY: 1,
      ...stats
    };
  }

  if (magic === "OP2D") {
    const He = view.getUint16(4, true);
    const We = view.getUint16(6, true);
    const cropH = view.getUint16(8, true);
    const cropW = view.getUint16(10, true);
    const shiftQ = view.getUint16(16, true);
    const orient = raw[18]!;
    const chFlags = raw[19]!;
    const stY = view.getFloat32(20, true);
    const stC = view.getFloat32(24, true);
    const stN = view.getFloat32(28, true);
    const stGs = view.getFloat32(32, true);
    const gritStd = view.getFloat32(36, true);
    const nGain = view.getFloat32(40, true);
    let pos = 44;
    const nxCdf = readF16Array(raw, pos, 17); pos += 34;
    const nyCdf = readF16Array(raw, pos, 17); pos += 34;
    const mq = new Float32Array(24 * 24 * 3);
    for (let i = 0; i < mq.length; i++) mq[i] = ((raw[pos + i]! << 24) >> 24) * 0.004;
    pos += 1728;

    const uY = unpackSparseIntGrid(raw, pos); pos = uY.nextPos;
    const uC = unpackSparseIntGrid(raw, pos); pos = uC.nextPos;
    const uN = unpackSparseIntGrid(raw, pos); pos = uN.nextPos;

    const bw = Math.min(128, We);
    const bh = Math.min(128, He);
    const n = bw * bh;
    const scaleX = bw / We;
    const scaleY = bh / He;
    const cwS = Math.max(8, Math.round(cropW * scaleX));
    const chS = Math.max(8, Math.round(cropH * scaleY));
    const sqS = Math.max(1, Math.round(Math.max(1, shiftQ) * (orient === 0 ? scaleX : scaleY)));

    const weave1 = (tile: Float32Array, tw: number, th: number): Float32Array => {
      const hi = resizeBilinear1(tile, tw, th, cwS, chS);
      const out = new Float32Array(n);
      const rng = new SplitMixRng(2026);
      if (orient === 0) {
        const nSteps = Math.max(1, (cwS / sqS) | 0);
        for (let y0 = 0; y0 < bh; y0 += chS) {
          const ht = Math.min(chS, bh - y0);
          const xs = rng.nextInt(nSteps) * sqS;
          for (let dy = 0; dy < ht; dy++) {
            for (let x = 0; x < bw; x++) {
              out[(y0 + dy) * bw + x] = hi[dy * cwS + ((x + xs) % cwS)]!;
            }
          }
        }
      } else {
        const nSteps = Math.max(1, (chS / sqS) | 0);
        for (let x0 = 0; x0 < bw; x0 += cwS) {
          const wt = Math.min(cwS, bw - x0);
          const ys = rng.nextInt(nSteps) * sqS;
          for (let y = 0; y < bh; y++) {
            for (let dx = 0; dx < wt; dx++) {
              out[y * bw + (x0 + dx)] = hi[((y + ys) % chS) * cwS + dx]!;
            }
          }
        }
      }
      return out;
    };

    const weave3 = (tile: Float32Array, tw: number, th: number, jitter: boolean): Float32Array => {
      const hi = resizeBilinear3(tile, tw, th, cwS, chS);
      const out = new Float32Array(n * 3);
      const rng = new SplitMixRng(2026);
      if (orient === 0) {
        const nSteps = Math.max(1, (cwS / sqS) | 0);
        for (let y0 = 0; y0 < bh; y0 += chS) {
          const ht = Math.min(chS, bh - y0);
          const xs = rng.nextInt(nSteps) * sqS;
          const gain = jitter ? rng.nextUniform(0.985, 1.015) : 1;
          for (let dy = 0; dy < ht; dy++) {
            for (let x = 0; x < bw; x++) {
              const src = (dy * cwS + ((x + xs) % cwS)) * 3;
              const dst = ((y0 + dy) * bw + x) * 3;
              out[dst] = hi[src]! * gain;
              out[dst + 1] = hi[src + 1]! * gain;
              out[dst + 2] = hi[src + 2]! * gain;
            }
          }
        }
      } else {
        const nSteps = Math.max(1, (chS / sqS) | 0);
        for (let x0 = 0; x0 < bw; x0 += cwS) {
          const wt = Math.min(cwS, bw - x0);
          const ys = rng.nextInt(nSteps) * sqS;
          const gain = jitter ? rng.nextUniform(0.985, 1.015) : 1;
          for (let y = 0; y < bh; y++) {
            for (let dx = 0; dx < wt; dx++) {
              const src = (((y + ys) % chS) * cwS + dx) * 3;
              const dst = (y * bw + (x0 + dx)) * 3;
              out[dst] = hi[src]! * gain;
              out[dst + 1] = hi[src + 1]! * gain;
              out[dst + 2] = hi[src + 2]! * gain;
            }
          }
        }
      }
      return out;
    };

    const rdTile = ycocgToRgb(
      dct8DecodePlane(uY.grid.planes[0]!, uY.grid.H, uY.grid.W, stY),
      uY.grid.H,
      uY.grid.W,
      dct8DecodePlane(uC.grid.planes[0]!, uC.grid.H, uC.grid.W, stC),
      uC.grid.H,
      uC.grid.W,
      dct8DecodePlane(uC.grid.planes[1]!, uC.grid.H, uC.grid.W, stC)
    );
    const diff = weave3(rdTile, uY.grid.W, uY.grid.H, true);
    const mqHi = resizeBilinear3(mq, 24, 24, bw, bh);
    for (let i = 0; i < n * 3; i++) {
      diff[i] = Math.min(1, Math.max(0, diff[i]! + mqHi[i]!));
    }

    let nx: Float32Array;
    let ny: Float32Array;
    if (chFlags & 2) {
      nx = weave1(dct8DecodePlane(uN.grid.planes[0]!, uN.grid.H, uN.grid.W, stN), uN.grid.W, uN.grid.H);
      ny = weave1(dct8DecodePlane(uN.grid.planes[1]!, uN.grid.H, uN.grid.W, stN), uN.grid.W, uN.grid.H);
      matchCdf17InPlace(nx, nxCdf);
      matchCdf17InPlace(ny, nyCdf);
    } else {
      nx = new Float32Array(n);
      ny = new Float32Array(n);
    }

    const aux = unpackAuxGlossSpec(
      raw, pos, chFlags, bw, bh, stGs,
      weave1,
      (t, tw, th) => weave3(t, tw, th, false)
    );
    const stats = summarizeRawGlossSpec(aux.gloss, aux.spec, n);
    return {
      logicalW: Math.min(maxLogicalDim, We),
      logicalH: Math.min(maxLogicalDim, He),
      baseW: bw,
      baseH: bh,
      chFlags,
      diffRgb: diff,
      coarseDiffRgb: null,
      nx,
      ny,
      gloss: aux.gloss,
      specRgb: aux.spec,
      auxBytes: null,
      hasAlpha: false,
      hasWood: false,
      alphaField: null,
      emissiveField: null,
      gritDiffuse: gritStd * 0.94,
      gritNormal: (chFlags & 2) !== 0 ? gritStd * 0.8 : 0,
      woodAmp: 0,
      normalGain: nGain,
      allowDiffuseScale: true,
      splats: [],
      sdfLayer: null,
      sdfScaleX: 1,
      sdfScaleY: 1,
      ...stats
    };
  }

  if (magic === "OP2A") {
    const He = view.getUint16(4, true);
    const We = view.getUint16(6, true);
    const chFlags = view.getUint16(12, true);
    const stY = view.getFloat32(14, true);
    const stC = view.getFloat32(18, true);
    const stN = view.getFloat32(22, true);
    const stGs = view.getFloat32(26, true);
    const gritStd = view.getFloat32(30, true);
    const nGain = view.getFloat32(34, true);
    let pos = 38;
    const dMean = readF16Array(raw, pos, 3); pos += 6;
    const nxCdf = readF16Array(raw, pos, 17); pos += 34;
    const nyCdf = readF16Array(raw, pos, 17); pos += 34;

    const uY = unpackSparseIntGrid(raw, pos); pos = uY.nextPos;
    const uC = unpackSparseIntGrid(raw, pos); pos = uC.nextPos;
    const uN = unpackSparseIntGrid(raw, pos); pos = uN.nextPos;

    const bw = Math.min(128, We);
    const bh = Math.min(128, He);
    const n = bw * bh;

    let diff: Float32Array;
    if (uY.grid.H > 8) {
      const dLo = ycocgToRgb(
        dct8DecodePlane(uY.grid.planes[0]!, uY.grid.H, uY.grid.W, stY),
        uY.grid.H,
        uY.grid.W,
        dct8DecodePlane(uC.grid.planes[0]!, uC.grid.H, uC.grid.W, stC),
        uC.grid.H,
        uC.grid.W,
        dct8DecodePlane(uC.grid.planes[1]!, uC.grid.H, uC.grid.W, stC)
      );
      diff = resizeBilinear3(dLo, uY.grid.W, uY.grid.H, bw, bh);
    } else {
      diff = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        diff[i * 3] = dMean[0]!;
        diff[i * 3 + 1] = dMean[1]!;
        diff[i * 3 + 2] = dMean[2]!;
      }
    }

    let nx: Float32Array;
    let ny: Float32Array;
    if (uN.grid.H > 8) {
      nx = resizeBilinear1(dct8DecodePlane(uN.grid.planes[0]!, uN.grid.H, uN.grid.W, stN), uN.grid.W, uN.grid.H, bw, bh);
      ny = resizeBilinear1(dct8DecodePlane(uN.grid.planes[1]!, uN.grid.H, uN.grid.W, stN), uN.grid.W, uN.grid.H, bw, bh);
      matchCdf17InPlace(nx, nxCdf);
      matchCdf17InPlace(ny, nyCdf);
    } else {
      nx = new Float32Array(n);
      ny = new Float32Array(n);
    }

    const aux = unpackAuxGlossSpec(raw, pos, chFlags, bw, bh, stGs);
    const stats = summarizeRawGlossSpec(aux.gloss, aux.spec, n);
    return {
      logicalW: Math.min(maxLogicalDim, We),
      logicalH: Math.min(maxLogicalDim, He),
      baseW: bw,
      baseH: bh,
      chFlags,
      diffRgb: diff,
      coarseDiffRgb: null,
      nx,
      ny,
      gloss: aux.gloss,
      specRgb: aux.spec,
      auxBytes: null,
      hasAlpha: false,
      hasWood: false,
      alphaField: null,
      emissiveField: null,
      gritDiffuse: gritStd * 0.76,
      gritNormal: gritStd * 0.45,
      woodAmp: 0,
      normalGain: nGain,
      allowDiffuseScale: true,
      splats: [],
      sdfLayer: null,
      sdfScaleX: 1,
      sdfScaleY: 1,
      ...stats
    };
  }

  throw new Error(`Unsupported OPRC tiling magic '${magic}'`);
}

function decodePropBase(
  raw: Uint8Array,
  primMeshes: readonly OprcDecodedMesh[],
  maxNonVectorDim: number
): DecodedRawProceduralPacket {
  const magic = String.fromCharCode(raw[0]!, raw[1]!, raw[2]!, raw[3]!);
  if (magic === "OP2C" || magic === "OP2T" || magic === "OP2D" || magic === "OP2A") {
    return decodeTilingBase(raw, maxNonVectorDim);
  }
  if (!["OP4I", "OP4S", "OP4J", "OP4T", "OP4U", "OP4V", "OP4W", "OP4X"].includes(magic)) {
    throw new Error(`Unsupported OPRC prop magic '${magic}'`);
  }

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const He = view.getUint16(4, true);
  const We = view.getUint16(6, true);
  const Mh = view.getUint16(8, true);
  const Mw = view.getUint16(10, true);
  const chFlags = view.getUint16(20, true);
  const nIsl = Math.max(1, view.getUint16(22, true));
  const K = raw[24]!;
  const hasVec = raw[25]! !== 0;

  const isExt = ["OP4J", "OP4T", "OP4U", "OP4V", "OP4W", "OP4X"].includes(magic);
  const stY = view.getFloat32(26, true);
  const stC = view.getFloat32(30, true);
  const stN = view.getFloat32(34, true);
  const stGs = view.getFloat32(38, true);
  const woodAmp = view.getFloat32(42, true);
  const gritMad = view.getFloat32(46, true);
  let gritNMad: number;
  let nGain: number;
  let specGain: number;
  let pos: number;
  if (isExt) {
    gritNMad = view.getFloat32(50, true);
    nGain = view.getFloat32(54, true);
    specGain = view.getFloat32(58, true);
    pos = 62;
  } else {
    gritNMad = gritMad * 0.6;
    nGain = view.getFloat32(50, true);
    specGain = view.getFloat32(54, true);
    pos = 58;
  }

  const recipes = readF16Array(raw, pos, K * 15); pos += K * 30;
  const pIds = raw.subarray(pos, pos + nIsl); pos += nIsl;
  const gModes = raw.subarray(pos, pos + nIsl); pos += nIsl;
  const nxCdf = readF16Array(raw, pos, 17); pos += 34;
  const nyCdf = readF16Array(raw, pos, 17); pos += 34;

  // Keep full 1024x1024 logical VT resolution on hero vector decal props (Image-GS + SDF-16 menus/books/signs);
  // smooth props & 256x256 Smooth-SDF cutout foliage use maxNonVectorDim (512 = 2x supersampled over 256 base).
  const keepFullRes = hasVec;
  const logicalW = keepFullRes ? We : Math.min(maxNonVectorDim, We);
  const logicalH = keepFullRes ? He : Math.min(maxNonVectorDim, He);
  const bw = Math.min(128, We);
  const bh = Math.min(128, He);
  const n = bw * bh;

  const uvW = Math.min(128, bw);
  const uvH = Math.min(128, bh);
  const ctx = buildPropUvContext(primMeshes, uvW, uvH);

  const diff = new Float32Array(n * 3);
  const gloss = new Float32Array(n);
  const spec = new Float32Array(n * 3);
  const woodAux = new Uint8Array(n);
  let anyWood = false;

  // Compute active median recipe fallback for inactive UV gutter pixels
  const fallback7 = new Float32Array(7);
  if (K > 0) {
    for (let c = 0; c < 7; c++) fallback7[c] = recipes[c]!;
  }

  for (let y = 0; y < bh; y++) {
    const uy = Math.min(uvH - 1, Math.floor((y * uvH) / bh));
    for (let x = 0; x < bw; x++) {
      const i = y * bw + x;
      const cIdx = uy * uvW + Math.min(uvW - 1, Math.floor((x * uvW) / bw));
      const rawIsl = ctx.islMap[cIdx]!;
      if (rawIsl >= 0) {
        const safeIsl = Math.min(nIsl - 1, rawIsl);
        const rid = Math.min(Math.max(0, K - 1), pIds[safeIsl]!);
        const rOff = rid * 15;
        const w = ctx.wearMap[cIdx]!;
        const d = ctx.dirtMap[cIdx]!;
      diff[i * 3] = Math.min(1, Math.max(0, recipes[rOff]! + recipes[rOff + 7]! * w + recipes[rOff + 11]! * d));
      diff[i * 3 + 1] = Math.min(1, Math.max(0, recipes[rOff + 1]! + recipes[rOff + 8]! * w + recipes[rOff + 12]! * d));
      diff[i * 3 + 2] = Math.min(1, Math.max(0, recipes[rOff + 2]! + recipes[rOff + 9]! * w + recipes[rOff + 13]! * d));
      gloss[i] = Math.min(1, Math.max(0, recipes[rOff + 3]! + recipes[rOff + 10]! * w + recipes[rOff + 14]! * d));
      spec[i * 3] = recipes[rOff + 4]!;
      spec[i * 3 + 1] = recipes[rOff + 5]!;
      spec[i * 3 + 2] = recipes[rOff + 6]!;
      const gm = gModes[safeIsl]!;
      if (gm > 0 && woodAmp > 1e-4) {
        anyWood = true;
        woodAux[i] = gm === 1 ? 85 : 170;
      }
    } else {
      diff[i * 3] = fallback7[0]!;
      diff[i * 3 + 1] = fallback7[1]!;
      diff[i * 3 + 2] = fallback7[2]!;
      gloss[i] = fallback7[3]!;
      spec[i * 3] = fallback7[4]!;
        spec[i * 3 + 1] = fallback7[5]!;
        spec[i * 3 + 2] = fallback7[6]!;
      }
    }
  }

  // Sparse 8x8 DCT Albedo residual
  const uY = unpackSparseIntGrid(raw, pos); pos = uY.nextPos;
  const uC = unpackSparseIntGrid(raw, pos); pos = uC.nextPos;
  let yNonZero = uY.grid.H > 8;
  if (!yNonZero) {
    const p0 = uY.grid.planes[0]!;
    for (let i = 0; i < p0.length; i++) {
      if (p0[i]! !== 0) { yNonZero = true; break; }
    }
  }
  if (yNonZero) {
    const rY = dct8DecodePlane(uY.grid.planes[0]!, uY.grid.H, uY.grid.W, stY);
    const rCo = resizeBilinear1(dct8DecodePlane(uC.grid.planes[0]!, uC.grid.H, uC.grid.W, stC), uC.grid.W, uC.grid.H, Mw, Mh);
    const rCg = resizeBilinear1(dct8DecodePlane(uC.grid.planes[1]!, uC.grid.H, uC.grid.W, stC), uC.grid.W, uC.grid.H, Mw, Mh);
    const rdLo = new Float32Array(Mh * Mw * 3);
    for (let i = 0; i < Mh * Mw; i++) {
      const y = rY[i]!, co = rCo[i]!, cg = rCg[i]!;
      rdLo[i * 3] = y + co - cg;
      rdLo[i * 3 + 1] = y + cg;
      rdLo[i * 3 + 2] = y - co - cg;
    }
    const rdHi = resizeBilinear3(rdLo, Mw, Mh, bw, bh);
    for (let i = 0; i < n * 3; i++) {
      diff[i] = Math.min(1, Math.max(0, diff[i]! + rdHi[i]!));
    }
  }

  // Image-GS 2D Gaussians & SDF-16 4x4 micro-contour codebook
  const lGs = view.getUint32(pos, true);
  pos += 4;
  let splats: DecodedImageGsSplat[] = [];
  let sdfLayer: DecodedSdf16Layer | null = null;
  if (lGs > 0) {
    splats = decodeImageGs2dSplats(raw, pos, logicalW, logicalH);
    pos += lGs;
    const sdfRes = decodeSdf16Layer(raw, pos, He, We);
    sdfLayer = sdfRes.layer;
    pos = sdfRes.nextPos;
  }

  // Normals
  const uN = unpackSparseIntGrid(raw, pos); pos = uN.nextPos;
  let nNonZero = uN.grid.H > 8;
  if (!nNonZero) {
    for (const pl of uN.grid.planes) {
      for (let i = 0; i < pl.length; i++) {
        if (pl[i]! !== 0) { nNonZero = true; break; }
      }
    }
  }
  let nx: Float32Array;
  let ny: Float32Array;
  if (nNonZero) {
    nx = resizeBilinear1(dct8DecodePlane(uN.grid.planes[0]!, uN.grid.H, uN.grid.W, stN), uN.grid.W, uN.grid.H, bw, bh);
    ny = resizeBilinear1(dct8DecodePlane(uN.grid.planes[1]!, uN.grid.H, uN.grid.W, stN), uN.grid.W, uN.grid.H, bw, bh);
    matchCdf17InPlace(nx, nxCdf);
    matchCdf17InPlace(ny, nyCdf);
  } else {
    nx = new Float32Array(n);
    ny = new Float32Array(n);
  }

  // Gloss variation
  if (chFlags & CHF_GLOSS_VAR) {
    const gCdf = readF16Array(raw, pos, 17); pos += 34;
    const uG = unpackSparseIntGrid(raw, pos); pos = uG.nextPos;
    const dG = resizeBilinear1(dct8DecodePlane(uG.grid.planes[0]!, uG.grid.H, uG.grid.W, stGs), uG.grid.W, uG.grid.H, bw, bh);
    for (let i = 0; i < n; i++) gloss[i] = Math.min(1, Math.max(0, gloss[i]! + dG[i]!));
    matchCdf17InPlace(gloss, gCdf);
    for (let i = 0; i < n; i++) gloss[i] = Math.min(1, Math.max(0, gloss[i]!));
  }

  // Spec variation
  if (chFlags & CHF_SPEC_VAR) {
    const sCdf = readF16Array(raw, pos, 17); pos += 34;
    const uS = unpackSparseIntGrid(raw, pos); pos = uS.nextPos;
    const dS = resizeBilinear1(dct8DecodePlane(uS.grid.planes[0]!, uS.grid.H, uS.grid.W, stGs), uS.grid.W, uS.grid.H, bw, bh);
    const curL = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const ds = dS[i]!;
      spec[i * 3] = Math.min(1, Math.max(0, spec[i * 3]! + ds));
      spec[i * 3 + 1] = Math.min(1, Math.max(0, spec[i * 3 + 1]! + ds));
      spec[i * 3 + 2] = Math.min(1, Math.max(0, spec[i * 3 + 2]! + ds));
      curL[i] = Math.max(1e-4, (spec[i * 3]! + spec[i * 3 + 1]! + spec[i * 3 + 2]!) / 3);
    }
    const tgtL = curL.slice();
    matchCdf17InPlace(tgtL, sCdf);
    for (let i = 0; i < n; i++) {
      const gain = Math.min(1, Math.max(0, tgtL[i]!)) / curL[i]!;
      spec[i * 3] = Math.min(1, Math.max(0, spec[i * 3]! * gain));
      spec[i * 3 + 1] = Math.min(1, Math.max(0, spec[i * 3 + 1]! * gain));
      spec[i * 3 + 2] = Math.min(1, Math.max(0, spec[i * 3 + 2]! * gain));
    }
  }

  if (Math.abs(specGain - 1) > 1e-3) {
    for (let i = 0; i < n * 3; i++) spec[i] = Math.min(1, Math.max(0, spec[i]! * specGain));
    if (magic === "OP4U" || magic === "OP4V") {
      const gp = Math.pow(specGain, 0.30);
      for (let i = 0; i < n; i++) gloss[i] = Math.min(0.995, Math.max(0, gloss[i]! * gp));
    } else if (magic === "OP4W" || magic === "OP4X") {
      const gp = Math.pow(specGain, 0.75);
      for (let i = 0; i < n; i++) gloss[i] = Math.min(0.995, Math.max(0, gloss[i]! * gp));
    }
  }

  // Alpha Smooth-SDF channel
  let hasAlpha = false;
  let alphaField: Float32Array | null = null;
  let auxBytes: Uint8Array | null = anyWood ? woodAux : null;
  if (chFlags & CHF_ALPHA) {
    hasAlpha = true;
    const isBin = raw[pos + 4]! !== 0;
    const stepA = view.getFloat32(pos + 5, true);
    pos += 9;
    const uA = unpackSparseIntGrid(raw, pos); pos = uA.nextPos;
    const aLo = dct8DecodePlane(uA.grid.planes[0]!, uA.grid.H, uA.grid.W, stepA);
    alphaField = resizeBilinear1(aLo, uA.grid.W, uA.grid.H, bw, bh);
    const alphaU8 = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const v = alphaField[i]!;
      const a = isBin
        ? Math.min(1, Math.max(0, 0.5 + 0.5 * Math.tanh(v * 3.4)))
        : Math.min(1, Math.max(0, v * 0.5 + 0.5));
      alphaField[i] = a;
      alphaU8[i] = Math.round(a * 255);
    }
    auxBytes = alphaU8;
  }

  // Emissive channel: preserve exact spatial sRGB mask (never contaminate albedo or smear uniformly across metal frames)
  let emissiveField: Float32Array | null = null;
  if (chFlags & CHF_EMI) {
    const stepE = view.getFloat32(pos + 4, true);
    pos += 8;
    const uEy = unpackSparseIntGrid(raw, pos); pos = uEy.nextPos;
    const uEc = unpackSparseIntGrid(raw, pos); pos = uEc.nextPos;
    const emiLo = ycocgToRgb(
      dct8DecodePlane(uEy.grid.planes[0]!, uEy.grid.H, uEy.grid.W, stepE),
      uEy.grid.H,
      uEy.grid.W,
      dct8DecodePlane(uEc.grid.planes[0]!, uEc.grid.H, uEc.grid.W, stepE * 1.1),
      uEc.grid.H,
      uEc.grid.W,
      dct8DecodePlane(uEc.grid.planes[1]!, uEc.grid.H, uEc.grid.W, stepE * 1.1)
    );
    const emiHi = resizeBilinear3(emiLo, uEy.grid.W, uEy.grid.H, bw, bh);
    let anyEmissive = false;
    for (let i = 0; i < n * 3; i++) {
      const v = emiHi[i]!;
      if (v < 0.012) {
        emiHi[i] = 0;
      } else {
        emiHi[i] = Math.min(1, v);
        anyEmissive = true;
      }
    }
    if (anyEmissive) {
      emissiveField = emiHi;
    }
  }

  const effWoodAmp = anyWood && !hasAlpha ? woodAmp : 0;
  const allowDiffuseScale = !hasVec && splats.length === 0 && sdfLayer === null;
  const coarseDiffRgb = buildCoarseVectorDiff(
    diff,
    bw,
    bh,
    logicalW,
    logicalH,
    splats,
    sdfLayer,
    anyWood && !hasAlpha ? woodAux : null
  );
  const stats = summarizeRawGlossSpec(gloss, spec, n);
  return {
    logicalW,
    logicalH,
    baseW: bw,
    baseH: bh,
    chFlags,
    diffRgb: diff,
    coarseDiffRgb,
    nx,
    ny,
    gloss,
    specRgb: spec,
    auxBytes,
    hasAlpha,
    hasWood: anyWood && !hasAlpha,
    alphaField,
    emissiveField,
    gritDiffuse: gritMad,
    gritNormal: gritNMad,
    woodAmp: effWoodAmp,
    normalGain: nGain,
    allowDiffuseScale,
    splats,
    sdfLayer,
    sdfScaleX: We / Math.max(1, logicalW),
    sdfScaleY: He / Math.max(1, logicalH),
    ...stats
  };
}

function wrapCoord(coord: number, limit: number, repeat: boolean): number {
  if (repeat) {
    return ((coord % limit) + limit) % limit;
  }
  return Math.max(0, Math.min(limit - 1, coord));
}

function sampleBaseWords(
  base: DecodedProceduralBase,
  mipW: number,
  mipH: number,
  mx: number,
  my: number,
  repeat: boolean,
  useCoarse = false
): [number, number] {
  const wx = wrapCoord(mx, mipW, repeat);
  const wy = wrapCoord(my, mipH, repeat);
  const bx = Math.min(base.baseW - 1, Math.max(0, Math.floor(((wx + 0.5) / mipW) * base.baseW)));
  const by = Math.min(base.baseH - 1, Math.max(0, Math.floor(((wy + 0.5) / mipH) * base.baseH)));
  const idx = (by * base.baseW + bx) * 2;
  const words = useCoarse && base.coarseBaseFieldWords ? base.coarseBaseFieldWords : base.baseFieldWords;
  return [words[idx]!, words[idx + 1]!];
}

function buildOprtTileForRegion(
  base: DecodedProceduralBase,
  mip: number,
  tileX: number,
  tileY: number,
  isTail: boolean,
  tailFirst: number,
  mipCount: number,
  repeat: boolean,
  seed: number
): Uint8Array {
  const mipScale = 1 / 2 ** mip;
  const mipAtten = mip === 0 ? 1 : mip === 1 ? 0.45 : 0.12;
  let flags =
    (isTail ? OPRT_FLAG_IS_TAIL : 0) |
    (base.hasAlpha ? OPRT_FLAG_HAS_ALPHA : 0) |
    (base.hasWood ? OPRT_FLAG_HAS_WOOD : 0);

  if (isTail) {
    // 36x36 per-block exact sub-mip packer matching IMAGE_TAIL_ORIGINS (`ImageTextureCook.ts:662`)
    const baseGridWords = new Uint32Array(36 * 36 * 3);
    // Default background fill from coarsest 1x1 mip (using pre-filtered coarse vector field)
    const defPair = sampleBaseWords(base, 1, 1, 0, 0, repeat, true);
    for (let bi = 0; bi < 36 * 36; bi++) {
      baseGridWords[bi * 3] = defPair[0];
      baseGridWords[bi * 3 + 1] = defPair[1];
      baseGridWords[bi * 3 + 2] = 0;
    }

    for (let m = tailFirst; m < mipCount; m++) {
      const origin = IMAGE_TAIL_ORIGINS[m - tailFirst];
      if (!origin) break;
      const mw = Math.max(1, Math.floor(base.logicalW / 2 ** m));
      const mh = Math.max(1, Math.floor(base.logicalH / 2 ** m));
      const pw = Math.ceil((mw + 16) / 4) * 4;
      const ph = Math.ceil((mh + 16) / 4) * 4;
      const bx0 = origin[0] >>> 2;
      const by0 = origin[1] >>> 2;
      const bCols = pw >>> 2;
      const bRows = ph >>> 2;

      for (let lby = 0; lby < bRows; lby++) {
        for (let lbx = 0; lbx < bCols; lbx++) {
          const gbx = bx0 + lbx;
          const gby = by0 + lby;
          if (gbx >= 36 || gby >= 36) continue;
          const subX = lbx * 4 - IMAGE_PAGE_GUTTER;
          const subY = lby * 4 - IMAGE_PAGE_GUTTER;

          const qPairs = [
            sampleBaseWords(base, mw, mh, subX + 1, subY + 1, repeat, true),
            sampleBaseWords(base, mw, mh, subX + 3, subY + 1, repeat, true),
            sampleBaseWords(base, mw, mh, subX + 1, subY + 3, repeat, true),
            sampleBaseWords(base, mw, mh, subX + 3, subY + 3, repeat, true)
          ] as const;

          let sumR = 0, sumG = 0, sumB = 0, sumA = 0;
          let sumNx = 0, sumNy = 0, sumRo = 0, sumMe = 0;
          const qLuma = [0, 0, 0, 0];
          for (let q = 0; q < 4; q++) {
            const w0 = qPairs[q]![0];
            const w1 = qPairs[q]![1];
            const r = w0 & 255, g = (w0 >>> 8) & 255, b = (w0 >>> 16) & 255, a = (w0 >>> 24) & 255;
            sumR += r; sumG += g; sumB += b; sumA += a;
            qLuma[q] = (r + 2 * g + b) >>> 2;
            sumNx += w1 & 255;
            sumNy += (w1 >>> 8) & 255;
            sumRo += (w1 >>> 16) & 255;
            sumMe += (w1 >>> 24) & 255;
          }
          const mR = (sumR + 2) >>> 2;
          const mG = (sumG + 2) >>> 2;
          const mB = (sumB + 2) >>> 2;
          const mA = (sumA + 2) >>> 2;
          const meanLuma = (mR + 2 * mG + mB) >>> 2;

          const d0 = Math.max(-127, Math.min(127, qLuma[0]! - meanLuma)) & 0xff;
          const d1 = Math.max(-127, Math.min(127, qLuma[1]! - meanLuma)) & 0xff;
          const d2 = Math.max(-127, Math.min(127, qLuma[2]! - meanLuma)) & 0xff;
          const d3 = Math.max(-127, Math.min(127, qLuma[3]! - meanLuma)) & 0xff;

          const bAt = (gby * 36 + gbx) * 3;
          baseGridWords[bAt] = (mR | (mG << 8) | (mB << 16) | (mA << 24)) >>> 0;
          baseGridWords[bAt + 1] =
            (((sumNx + 2) >>> 2) |
              (((sumNy + 2) >>> 2) << 8) |
              (((sumRo + 2) >>> 2) << 16) |
              (((sumMe + 2) >>> 2) << 24)) >>> 0;
          baseGridWords[bAt + 2] = (d0 | (d1 << 8) | (d2 << 16) | (d3 << 24)) >>> 0;
        }
      }
    }

    return packOprcTilePayload({
      flags,
      width: IMAGE_PAGE_SIZE,
      height: IMAGE_PAGE_SIZE,
      gridW: 36,
      gridH: 36,
      splatCount: 0,
      tileOriginX: 0,
      tileOriginY: 0,
      mipLevel: mip,
      materialSeed: seed & 0xffffff,
      gritDiffuse: 0,
      gritNormal: 0,
      woodAmp: 0,
      normalGain: base.normalGain,
      baseGridWords,
      splatWords: new Uint32Array(0),
      sdfWords: new Uint32Array(0)
    });
  }

  // Regular 144x144 VT tile (`19x19` 8-px control grid + culled Image-GS splats + culled SDF-16 tokens).
  // Mip 0..1 evaluate full-res GPU Image-GS/SDF-16 on the clean base; Mip >= 2 sample the pre-filtered coarse vector base.
  const useCoarseVec = mip >= 2;
  const mw = Math.max(1, Math.floor(base.logicalW / 2 ** mip));
  const mh = Math.max(1, Math.floor(base.logicalH / 2 ** mip));
  const originX = tileX - IMAGE_PAGE_GUTTER;
  const originY = tileY - IMAGE_PAGE_GUTTER;

  const baseGridWords = new Uint32Array(19 * 19 * 2);
  for (let gy = 0; gy < 19; gy++) {
    const my = originY + gy * 8;
    for (let gx = 0; gx < 19; gx++) {
      const mx = originX + gx * 8;
      const pair = sampleBaseWords(base, mw, mh, mx, my, repeat, useCoarseVec);
      const nAt = (gy * 19 + gx) * 2;
      baseGridWords[nAt] = pair[0];
      baseGridWords[nAt + 1] = pair[1];
    }
  }

  // Cull Image-GS 2D Gaussians to this 144x144 tile window (active on Mip 0 and Mip 1)
  const culledSplats: number[] = [];
  if (base.splats.length > 0 && mip <= 1) {
    for (const sp of base.splats) {
      const lx = sp.mx * mipScale - originX;
      const ly = sp.my * mipScale - originY;
      const r = sp.radiusPx * mipScale;
      if (lx + r >= 0 && lx - r <= IMAGE_PAGE_SIZE && ly + r >= 0 && ly - r <= IMAGE_PAGE_SIZE) {
        culledSplats.push(
          packFloat16x2(lx, ly),
          packFloat16x2(sp.cosOverSu / mipScale, sp.sinOverSu / mipScale),
          packFloat16x2(sp.suOverSv, sp.amp * (mip === 0 ? 1 : 0.72))
        );
        if (culledSplats.length >= 384 * 3) break;
      }
    }
  }
  const splatCount = culledSplats.length / 3;
  const splatWords = splatCount > 0 ? Uint32Array.from(culledSplats) : new Uint32Array(0);

  // Cull SDF-16 4x4 micro-contour blocks on Mip 0 when 1:1 aligned with native 4x4 cells
  let sdfWords = new Uint32Array(0);
  if (base.sdfLayer && mip === 0 && base.sdfScaleX === 1 && base.sdfScaleY === 1) {
    const sdf = base.sdfLayer;
    const maskWords = new Uint32Array(41);
    const tokBytes = new Uint8Array(324 * 4);
    let activeInTile = 0;
    for (let by = 0; by < 36; by++) {
      const cy = wrapCoord((originY >> 2) + by, sdf.gh, repeat);
      for (let bx = 0; bx < 36; bx++) {
        const cx = wrapCoord((originX >> 2) + bx, sdf.gw, repeat);
        const cIdx = cy * sdf.gw + cx;
        if (sdf.activeMask[cIdx]!) {
          const bIdx = by * 36 + bx;
          maskWords[bIdx >>> 5]! |= 1 << (bIdx & 31);
          tokBytes[bIdx] = sdf.cellTokens[cIdx]!;
          activeInTile++;
        }
      }
    }
    if (activeInTile > 0) {
      flags |= OPRT_FLAG_HAS_SDF;
      sdfWords = new Uint32Array(OPRT_SDF_TOTAL_WORDS);
      sdfWords.set(sdf.codebookWords, 0);
      sdfWords.set(maskWords, 68);
      sdfWords.set(new Uint32Array(tokBytes.buffer), 68 + 41);
    }
  }

  // double check packFloat16x2 dependency kept active
  void float32ToFloat16Bits;

  return packOprcTilePayload({
    flags,
    width: IMAGE_PAGE_SIZE,
    height: IMAGE_PAGE_SIZE,
    gridW: 19,
    gridH: 19,
    splatCount,
    tileOriginX: originX,
    tileOriginY: originY,
    mipLevel: mip,
    materialSeed: seed & 0xffffff,
    gritDiffuse: base.gritDiffuse * mipAtten,
    gritNormal: base.gritNormal * mipAtten,
    woodAmp: base.woodAmp * mipAtten,
    normalGain: base.normalGain,
    baseGridWords,
    splatWords,
    sdfWords
  });
}

function buildExactCoverageMips(
  alphaField: Float32Array,
  bw: number,
  bh: number,
  logicalW: number,
  logicalH: number
): Uint8Array[] {
  const mipCount = imageMipCount(logicalW, logicalH);
  const mips: Uint8Array[] = new Array(mipCount);
  let curW = logicalW;
  let curH = logicalH;
  let curF = resizeBilinear1(alphaField, bw, bh, curW, curH);
  for (let m = 0; m < mipCount; m++) {
    const u8 = new Uint8Array(curW * curH);
    for (let i = 0; i < u8.length; i++) {
      u8[i] = Math.min(255, Math.max(0, Math.round(curF[i]! * 255)));
    }
    mips[m] = u8;
    if (m + 1 < mipCount) {
      const nw = Math.max(1, curW >> 1);
      const nh = Math.max(1, curH >> 1);
      const nxt = new Float32Array(nw * nh);
      for (let y = 0; y < nh; y++) {
        const y0 = Math.min(curH - 1, y * 2);
        const y1 = Math.min(curH - 1, y * 2 + 1);
        for (let x = 0; x < nw; x++) {
          const x0 = Math.min(curW - 1, x * 2);
          const x1 = Math.min(curW - 1, x * 2 + 1);
          nxt[y * nw + x] =
            0.25 *
            (curF[y0 * curW + x0]! +
              curF[y0 * curW + x1]! +
              curF[y1 * curW + x0]! +
              curF[y1 * curW + x1]!);
        }
      }
      curW = nw;
      curH = nh;
      curF = nxt;
    }
  }
  return mips;
}

export interface OprcMaterialBatchOptions {
  /** Max logical VT dimension for smooth non-vector materials (`512` default; `1024` hero vector decals always stay 1K). */
  readonly maxNonVectorDimension?: 512 | 1024;
  readonly signal?: AbortSignal;
}

export interface OprcBuiltMaterialsResult {
  readonly materials: readonly StandardMaterial[];
  readonly sources: readonly ImageTextureSource[];
  readonly stats: {
    readonly containerMaterialPackets: number;
    readonly matchedTexturedSlots: number;
    readonly uniqueMaterialSets: number;
    readonly totalOprtTiles: number;
    readonly totalOprtBytes: number;
    readonly buildMs: number;
  };
  dispose(): void;
}

interface BuiltSourceTriple {
  readonly albedoSource: ImageTextureSource;
  readonly normalSource: ImageTextureSource;
  readonly ormSource: ImageTextureSource;
  readonly emissiveSource: ImageTextureSource | null;
  readonly diffuseScale: readonly [number, number, number];
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly exactCoverageCutoff: number | null;
}

/**
 * Decodes all Bistro `.oprc` materials and constructs `EEngine` `StandardMaterial`s backed by
 * 3-plane `oprc-procedural-bc` `ImageTextureSource` virtual triples.
 */
export function buildOprcSceneMaterials(
  container: OprcParsedContainer,
  materialsMeta: readonly OprcMaterialMeta[],
  meshes: readonly OprcDecodedMesh[],
  options: OprcMaterialBatchOptions = {}
): OprcBuiltMaterialsResult {
  const t0 = performance.now();
  const maxNonVectorDim = options.maxNonVectorDimension ?? 512;

  const expandStemCandidates = (rawStem: string): string[] => {
    const low = rawStem.trim().toLowerCase().replace(/\\/g, "/");
    if (!low) return [];
    const out = new Set<string>([low]);
    out.add(low.replace(/^textures\/shared\/tiling\//, ""));
    out.add(low.replace(/^textures\//, ""));
    const parts = low.split("/").filter(Boolean);
    if (parts.length >= 2) {
      out.add(`${parts[parts.length - 2]!}/${parts[parts.length - 1]!}`);
    }
    return [...out];
  };

  // Group meshes by all candidate normalized stems for fast O(1) prop UV-island lookup
  const meshesByStem = new Map<string, OprcDecodedMesh[]>();
  for (const dm of meshes) {
    const meta = materialsMeta[dm.materialIndex];
    if (!meta) continue;
    const stems = new Set<string>();
    for (const rs of [meta.stem, ...(meta.all_stems ?? [])]) {
      for (const cand of expandStemCandidates(rs)) stems.add(cand);
    }
    for (const st of stems) {
      let arr = meshesByStem.get(st);
      if (!arr) {
        arr = [];
        meshesByStem.set(st, arr);
      }
      arr.push(dm);
    }
  }

  // Shared in-memory blob slab served through `ImageTextureSource.setRangeReader`
  const payloadChunks: Uint8Array[] = [];
  const payloadOffsets: number[] = [];
  const payloadLengths: number[] = [];
  const hashToSlot = new Map<string, number>();
  let totalSlabBytes = 0;
  let totalOprtTiles = 0;

  const storePayload = (bytes: Uint8Array): { readonly sha256: string; readonly offset: number; readonly length: number } => {
    const sha256 = sha256HexSync(bytes);
    const existing = hashToSlot.get(sha256);
    if (existing !== undefined) {
      return {
        sha256,
        offset: payloadOffsets[existing]!,
        length: payloadLengths[existing]!
      };
    }
    const slot = payloadChunks.length;
    const off = totalSlabBytes;
    payloadChunks.push(bytes);
    payloadOffsets.push(off);
    payloadLengths.push(bytes.byteLength);
    totalSlabBytes += bytes.byteLength;
    hashToSlot.set(sha256, slot);
    return { sha256, offset: off, length: bytes.byteLength };
  };

  interface ResolvedRawPacket {
    readonly canonicalKey: string;
    readonly raw: DecodedRawProceduralPacket;
  }
  const rawPacketCache = new Map<string, DecodedRawProceduralPacket>();
  const getRawPacket = (meta: OprcMaterialMeta): ResolvedRawPacket | null => {
    const rawList = [meta.stem, ...(meta.all_stems ?? [])];
    for (const rs of rawList) {
      for (const cand of expandStemCandidates(rs)) {
        const tilingZst = container.tilingPackets.get(cand);
        if (tilingZst) {
          const cacheKey = `tiling:${cand}`;
          let dec = rawPacketCache.get(cacheKey);
          if (!dec) {
            dec = decodeTilingBase(decompressOprcZstd(tilingZst), maxNonVectorDim);
            rawPacketCache.set(cacheKey, dec);
          }
          return { canonicalKey: cacheKey, raw: dec };
        }
        const propZst = container.propPackets.get(cand);
        if (propZst) {
          const cacheKey = `prop:${cand}`;
          let dec = rawPacketCache.get(cacheKey);
          if (!dec) {
            const prims = meshesByStem.get(cand) ?? [];
            dec = decodePropBase(decompressOprcZstd(propZst), prims, maxNonVectorDim);
            rawPacketCache.set(cacheKey, dec);
          }
          return { canonicalKey: cacheKey, raw: dec };
        }
      }
    }
    return null;
  };

  interface PendingEmissive {
    readonly canonicalKey: string;
    readonly mip0: { readonly sha256: string; readonly offset: number; readonly bytes: number };
    readonly tail: { readonly sha256: string; readonly offset: number; readonly bytes: number };
  }
  const pendingEmissiveByCanon = new Map<string, PendingEmissive>();

  // Pre-build all unique triples first, then bind one contiguous ArrayBuffer slab to their range readers
  interface PendingTriple {
    readonly key: string;
    readonly canonicalKey: string;
    readonly base: DecodedProceduralBase;
    readonly repeat: boolean;
    readonly needsExactCoverage: boolean;
    readonly cutoff: number;
    readonly sharedOprtItems: Array<{
      readonly mip: number;
      readonly x: number;
      readonly y: number;
      readonly bytes: number;
      readonly sha256: string;
      readonly offset: number;
    }>;
    readonly coverageItems: Array<{
      readonly mip: number;
      readonly width: number;
      readonly height: number;
      readonly bytes: number;
      readonly sha256: string;
      readonly offset: number;
    }>;
  }

  interface MaterialBindingOverride {
    readonly tripleKey: string;
    readonly remBaseFactor: readonly [number, number, number];
    readonly overrideRoughness: number | null;
    readonly overrideMetallic: number | null;
  }

  const pendingByKey = new Map<string, PendingTriple>();
  const metaBindings = new Array<MaterialBindingOverride | null>(materialsMeta.length).fill(null);
  let matchedTexturedSlots = 0;

  const q200 = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 200);

  for (let mi = 0; mi < materialsMeta.length; mi++) {
    options.signal?.throwIfAborted();
    const meta = materialsMeta[mi]!;
    const resolved = getRawPacket(meta);
    if (!resolved) continue;
    matchedTexturedSlots++;
    const { canonicalKey, raw } = resolved;

    if (raw.emissiveField && !pendingEmissiveByCanon.has(canonicalKey)) {
      const { mip0Bytes, tailBytes } = buildEmissiveBc7Pages(raw.emissiveField, raw.baseW, raw.baseH);
      const s0 = storePayload(mip0Bytes);
      const s1 = storePayload(tailBytes);
      pendingEmissiveByCanon.set(canonicalKey, {
        canonicalKey,
        mip0: { sha256: s0.sha256, offset: s0.offset, bytes: s0.length },
        tail: { sha256: s1.sha256, offset: s1.offset, bytes: s1.length }
      });
    }

    const repeat = true; // Bistro UVs use wrap/repeat addressing on both tiling and multi-tile prop trims
    const needsExactCoverage = meta.alpha_mode === "MASK";
    const cutoff =
      needsExactCoverage && Number.isFinite(meta.alpha_cutoff) && meta.alpha_cutoff > 0 && meta.alpha_cutoff <= 1
        ? Math.fround(meta.alpha_cutoff)
        : 0.5;
    const rawAlphaFactor = meta.base_factor[3];
    const alphaFactor =
      needsExactCoverage && rawAlphaFactor !== undefined && Number.isFinite(rawAlphaFactor)
        ? Math.fround(Math.min(1, Math.max(0, rawAlphaFactor)))
        : 1;

    const bf: readonly [number, number, number] = [
      Math.min(1, Math.max(0, meta.base_factor[0] ?? 1)),
      Math.min(1, Math.max(0, meta.base_factor[1] ?? 1)),
      Math.min(1, Math.max(0, meta.base_factor[2] ?? 1))
    ];
    const sf: readonly [number, number, number] = [
      Math.min(1, Math.max(0, meta.spec_factor[0] ?? 0.04)),
      Math.min(1, Math.max(0, meta.spec_factor[1] ?? 0.04)),
      Math.min(1, Math.max(0, meta.spec_factor[2] ?? 0.04))
    ];
    const rawGf = Math.min(1, Math.max(0, meta.gloss_factor ?? 1));
    const hasDiffTex = (raw.chFlags & CHF_DIFF) !== 0;
    const hasDd = (raw.chFlags & CHF_DDNA) !== 0;
    const hasSpec = (raw.chFlags & CHF_SPEC) !== 0;
    // BC5 `_ddna.dds` has no gloss alpha channel, so DDS loaders pad alpha=255 (`raw.gloss === 1`,
    // `CHF_GLOSS_VAR === 0`). When an opaque/mask diffuse-textured material also leaves glTF's default
    // `glossinessFactor === 1.0`, treating the padded 255 as optical-mirror `roughness = 0.04` turns
    // plaster, concrete, wood, and foliage into wet chrome. Fall back to oegproc's missing-DDNA gloss
    // default (`0.52` -> roughness `0.48`, matching `gltf_io.py:579`).
    const missingGlossChannel =
      hasDiffTex &&
      meta.alpha_mode !== "BLEND" &&
      rawGf >= 0.995 &&
      (raw.chFlags & CHF_GLOSS_VAR) === 0 &&
      (!hasDd || raw.glossMin > 0.99);
    const gf = missingGlossChannel ? 0.52 : rawGf;

    // Determine if this (packet, meta) is pure dielectric with uniform gloss:
    // if so, multiple materials with different diffuse tints/gloss factors share ONE OPRT tile set!
    const maxEffSpec = hasSpec
      ? Math.max(raw.specMaxLin[0] * sf[0], raw.specMaxLin[1] * sf[1], raw.specMaxLin[2] * sf[2])
      : Math.max(sf[0], sf[1], sf[2]);
    const isPureDielectric = maxEffSpec <= 0.08;
    const isUniformGloss = !hasDd || raw.glossMax - raw.glossMin < 0.015;
    const useSharedDielectric = isPureDielectric && isUniformGloss;

    let key: string;
    let packFactors: PackBaseFieldFactors;
    let remBaseFactor: readonly [number, number, number];
    let overrideRoughness: number | null = null;
    let overrideMetallic: number | null = null;

    if (useSharedDielectric) {
      const meanTexGloss = hasDd ? 0.5 * (raw.glossMin + raw.glossMax) : 1.0;
      const effRough = Math.min(1, Math.max(0.04, 1 - meanTexGloss * gf));
      key = `${canonicalKey}|dielec|${needsExactCoverage ? `mask:${cutoff}:${alphaFactor}` : "std"}`;
      packFactors = {
        hasDd,
        hasSpec: false,
        baseFactor: [1, 1, 1],
        specFactor: [0.04, 0.04, 0.04],
        glossFactor: 0,
        forceDielectricUnitOrm: true
      };
      remBaseFactor = bf;
      overrideRoughness = effRough;
      overrideMetallic = 0;
    } else {
      // Metallic or spatially varying gloss: bake exact KHR_materials_pbrSpecularGlossiness factors
      // BEFORE specGlossToMetalRough so black-base metals (`chrome`, `Brushed_Metal`, `Forge_Metal`)
      // keep their full F0 specular reflectance while painted metals/props get accurate metallic & roughness.
      const keepBfOnMaterial = !raw.allowDiffuseScale && isPureDielectric;
      const foldBf: readonly [number, number, number] = keepBfOnMaterial ? [1, 1, 1] : bf;
      remBaseFactor = keepBfOnMaterial ? bf : [1, 1, 1];
      const pbrSig = `pbr:${q200(foldBf[0])},${q200(foldBf[1])},${q200(foldBf[2])}:${q200(sf[0])},${q200(sf[1])},${q200(sf[2])}:${q200(gf)}`;
      key = `${canonicalKey}|${pbrSig}|${needsExactCoverage ? `mask:${cutoff}:${alphaFactor}` : "std"}`;
      packFactors = {
        hasDd,
        hasSpec,
        baseFactor: foldBf,
        specFactor: sf,
        glossFactor: gf
      };
    }

    metaBindings[mi] = {
      tripleKey: key,
      remBaseFactor,
      overrideRoughness,
      overrideMetallic
    };
    if (pendingByKey.has(key)) continue;

    const packed = packBaseFieldWords(
      raw.baseW,
      raw.baseH,
      raw.diffRgb,
      raw.coarseDiffRgb,
      raw.nx,
      raw.ny,
      raw.gloss,
      raw.specRgb,
      raw.auxBytes,
      raw.gritDiffuse,
      raw.woodAmp,
      raw.allowDiffuseScale,
      packFactors
    );
    const base: DecodedProceduralBase = {
      logicalW: raw.logicalW,
      logicalH: raw.logicalH,
      baseW: raw.baseW,
      baseH: raw.baseH,
      baseFieldWords: packed.words,
      coarseBaseFieldWords: packed.coarseWords,
      diffuseScale: packed.diffuseScale,
      roughnessFactor: packed.roughnessFactor,
      metallicFactor: packed.metallicFactor,
      hasAlpha: raw.hasAlpha,
      hasWood: raw.hasWood,
      alphaField: raw.alphaField,
      gritDiffuse: packed.scaledGritDiffuse,
      gritNormal: raw.gritNormal,
      woodAmp: packed.scaledWoodAmp,
      normalGain: raw.normalGain,
      splats: raw.splats,
      sdfLayer: raw.sdfLayer,
      sdfScaleX: raw.sdfScaleX,
      sdfScaleY: raw.sdfScaleY
    };

    const seed = hashSeed32(canonicalKey);
    const mipCount = imageMipCount(base.logicalW, base.logicalH);
    const tailFirst = imageTailFirst(base.logicalW, base.logicalH);

    const sharedOprtItems: PendingTriple["sharedOprtItems"] = [];
    for (let mip = 0; mip < tailFirst; mip++) {
      const mw = Math.max(1, Math.floor(base.logicalW / 2 ** mip));
      const mh = Math.max(1, Math.floor(base.logicalH / 2 ** mip));
      const cols = Math.ceil(mw / IMAGE_PAGE_INTERIOR);
      const rows = Math.ceil(mh / IMAGE_PAGE_INTERIOR);
      for (let ty = 0; ty < rows; ty++) {
        for (let tx = 0; tx < cols; tx++) {
          const x = tx * IMAGE_PAGE_INTERIOR;
          const y = ty * IMAGE_PAGE_INTERIOR;
          const pkt = buildOprtTileForRegion(
            base, mip, x, y, false, tailFirst, mipCount, repeat, seed
          );
          const stored = storePayload(pkt);
          totalOprtTiles++;
          sharedOprtItems.push({
            mip,
            x,
            y,
            bytes: stored.length,
            sha256: stored.sha256,
            offset: stored.offset
          });
        }
      }
    }
    // Single packed tail page at `mip === tailFirst`
    {
      const pkt = buildOprtTileForRegion(
        base, tailFirst, 0, 0, true, tailFirst, mipCount, repeat, seed
      );
      const stored = storePayload(pkt);
      totalOprtTiles++;
      sharedOprtItems.push({
        mip: tailFirst,
        x: 0,
        y: 0,
        bytes: stored.length,
        sha256: stored.sha256,
        offset: stored.offset
      });
    }

    const coverageItems: PendingTriple["coverageItems"] = [];
    if (needsExactCoverage) {
      // Engine coverageProfile contract requires `alphaFactor === 1` and `diffuse_color.a === 1`.
      // Fold `meta.base_factor[3]` into the exact-r coverage field so `exactAlpha * 1 >= cutoff`
      // is mathematically identical to `texAlpha * base_factor[3] >= cutoff`.
      const rawAlphaSrc = base.alphaField ?? new Float32Array(base.baseW * base.baseH).fill(1);
      let alphaSrc = rawAlphaSrc;
      if (alphaFactor !== 1) {
        const scaled = new Float32Array(rawAlphaSrc.length);
        for (let i = 0; i < rawAlphaSrc.length; i++) {
          scaled[i] = rawAlphaSrc[i]! * alphaFactor;
        }
        alphaSrc = scaled;
      }
      const covMips = buildExactCoverageMips(
        alphaSrc, base.baseW, base.baseH, base.logicalW, base.logicalH
      );
      for (let mip = 0; mip < covMips.length; mip++) {
        const mw = Math.max(1, Math.floor(base.logicalW / 2 ** mip));
        const mh = Math.max(1, Math.floor(base.logicalH / 2 ** mip));
        const stored = storePayload(covMips[mip]!);
        coverageItems.push({
          mip,
          width: mw,
          height: mh,
          bytes: stored.length,
          sha256: stored.sha256,
          offset: stored.offset
        });
      }
    }

    pendingByKey.set(key, {
      key,
      canonicalKey,
      base,
      repeat,
      needsExactCoverage,
      cutoff,
      sharedOprtItems,
      coverageItems
    });
  }

  // Materialize single contiguous backing slab (`ArrayBuffer`) for zero-copy slice reads
  let slab: Uint8Array | null = new Uint8Array(Math.max(16, totalSlabBytes));
  for (let i = 0; i < payloadChunks.length; i++) {
    slab.set(payloadChunks[i]!, payloadOffsets[i]!);
  }
  payloadChunks.length = 0;

  const SLAB_URI = "https://local.invalid/oprc/slab.bin";
  const slabSizeStr = String(slab.byteLength);
  const rangeReader: AssetRangeRead = async (
    _url: string,
    offset: bigint,
    bytes: number,
    signal: AbortSignal
  ): Promise<ArrayBuffer> => {
    signal?.throwIfAborted();
    if (!slab) throw new Error("OPRC material slab was disposed");
    const off = Number(offset);
    if (
      !Number.isSafeInteger(off) ||
      off < 0 ||
      bytes < 0 ||
      off + bytes > slab.byteLength
    ) {
      throw new RangeError("OPRC range read exceeds material slab bounds");
    }
    return slab.slice(off, off + bytes).buffer;
  };

  const allSources: ImageTextureSource[] = [];
  const builtTriples = new Map<string, BuiltSourceTriple>();
  const builtEmissiveByCanon = new Map<string, ImageTextureSource>();
  const recipeHash = sha256HexSync(new TextEncoder().encode("eengine-oprc-procedural-bc-v1"));

  for (const [canonKey, emiEntry] of pendingEmissiveByCanon) {
    const emiDir: ImageTextureDirectory = {
      schemaVersion: 6,
      sourceRevision: sha256HexSync(new TextEncoder().encode(`oprc-emi:${canonKey}:128x128`)),
      recipe: recipeHash,
      width: 128,
      height: 128,
      mipCount: 8,
      quality: "high",
      logicalSemantic: "color-rgb",
      planes: [
        {
          semantic: "color-rgb",
          mode: "virtual",
          mips: "provided",
          target: "bc7-rgb",
          addressU: "repeat",
          addressV: "repeat",
          alphaScales: [],
          constants: [null, null, null, 255]
        }
      ],
      items: [
        {
          id: 0,
          plane: 0,
          mip: 0,
          x: 0,
          y: 0,
          width: IMAGE_PAGE_SIZE,
          height: IMAGE_PAGE_SIZE,
          kind: "bc-page",
          codec: "raw",
          bytes: emiEntry.mip0.bytes,
          decodedBytes: emiEntry.mip0.bytes,
          sha256: emiEntry.mip0.sha256
        },
        {
          id: 1,
          plane: 0,
          mip: 1,
          x: 0,
          y: 0,
          width: IMAGE_PAGE_SIZE,
          height: IMAGE_PAGE_SIZE,
          kind: "bc-page",
          codec: "raw",
          bytes: emiEntry.tail.bytes,
          decodedBytes: emiEntry.tail.bytes,
          sha256: emiEntry.tail.sha256
        }
      ]
    };
    const emiLocs = new Map<string, ImagePayloadLocation>([
      [emiEntry.mip0.sha256, { uri: SLAB_URI, offset: String(emiEntry.mip0.offset), objectBytes: slabSizeStr }],
      [emiEntry.tail.sha256, { uri: SLAB_URI, offset: String(emiEntry.tail.offset), objectBytes: slabSizeStr }]
    ]);
    const emiSource = ImageTextureSource.fromDirectory(
      `oprc:${canonKey}:emissive`,
      "https://local.invalid/oprc/",
      emiDir,
      emiLocs
    );
    emiSource.setRangeReader(rangeReader);
    allSources.push(emiSource);
    builtEmissiveByCanon.set(canonKey, emiSource);
  }

  for (const [key, entry] of pendingByKey) {
    const { canonicalKey, base, needsExactCoverage, cutoff, sharedOprtItems, coverageItems } = entry;
    const addressU: ImageTexturePlane["addressU"] = "repeat";
    const addressV: ImageTexturePlane["addressV"] = "repeat";
    const mipCount = imageMipCount(base.logicalW, base.logicalH);
    const revSeed = sha256HexSync(new TextEncoder().encode(`oprc-mat:${key}:${base.logicalW}x${base.logicalH}`));

    const makeLocations = (
      entries: ReadonlyArray<{ readonly sha256: string; readonly offset: number }>
    ): Map<string, ImagePayloadLocation> => {
      const locs = new Map<string, ImagePayloadLocation>();
      for (const e of entries) {
        locs.set(e.sha256, {
          uri: SLAB_URI,
          offset: String(e.offset),
          objectBytes: slabSizeStr
        });
      }
      return locs;
    };

    const makeVirtualItems = (): ImageTextureItem[] =>
      sharedOprtItems.map((it, idx) => ({
        id: idx,
        plane: 0,
        mip: it.mip,
        x: it.x,
        y: it.y,
        width: IMAGE_PAGE_SIZE,
        height: IMAGE_PAGE_SIZE,
        kind: "oprc-procedural-bc" as const,
        codec: "raw" as const,
        bytes: it.bytes,
        decodedBytes: it.bytes,
        sha256: it.sha256
      }));

    // 1. Albedo (Plane 0 = color-rgba virtual oprc-procedural-bc, optional Plane 1 = exact-r resident coverage)
    const albedoItems = makeVirtualItems();
    const albedoPlanes: ImageTexturePlane[] = [
      {
        semantic: "color-rgba",
        mode: "virtual",
        mips: "provided",
        target: "bc7-rgba",
        addressU,
        addressV,
        alphaScales: [],
        constants: [null, null, null, base.hasAlpha ? null : 255]
      }
    ];
    if (needsExactCoverage) {
      albedoPlanes.push({
        semantic: "exact-r",
        mode: "resident",
        mips: "provided",
        target: "r8",
        addressU,
        addressV,
        alphaScales: [],
        constants: [null, 0, 0, 255]
      });
      for (const cov of coverageItems) {
        albedoItems.push({
          id: albedoItems.length,
          plane: 1,
          mip: cov.mip,
          x: 0,
          y: 0,
          width: cov.width,
          height: cov.height,
          kind: "exact",
          codec: "raw",
          bytes: cov.bytes,
          decodedBytes: cov.bytes,
          sha256: cov.sha256
        });
      }
    }
    const albedoDir: ImageTextureDirectory = {
      schemaVersion: 6,
      sourceRevision: sha256HexSync(new TextEncoder().encode(`${revSeed}:albedo`)),
      recipe: recipeHash,
      width: base.logicalW,
      height: base.logicalH,
      mipCount,
      quality: "high",
      logicalSemantic: "color-rgba",
      ...(needsExactCoverage
        ? {
            coverageProfile: {
              method: "nvtt-bilinear-coverage-v1" as const,
              cutoff,
              alphaFactor: 1 as const,
              addressU,
              addressV
            }
          }
        : {}),
      planes: albedoPlanes,
      items: albedoItems
    };
    const albedoLocs = makeLocations([...sharedOprtItems, ...coverageItems]);
    const albedoSource = ImageTextureSource.fromDirectory(
      `oprc:${key}:albedo`,
      "https://local.invalid/oprc/",
      albedoDir,
      albedoLocs
    );
    albedoSource.setRangeReader(rangeReader);

    // 2. Normal-XY (Plane 0 = normal-xy virtual oprc-procedural-bc)
    const normalDir: ImageTextureDirectory = {
      schemaVersion: 6,
      sourceRevision: sha256HexSync(new TextEncoder().encode(`${revSeed}:normal`)),
      recipe: recipeHash,
      width: base.logicalW,
      height: base.logicalH,
      mipCount,
      quality: "high",
      logicalSemantic: "normal-xy",
      planes: [
        {
          semantic: "normal-xy",
          mode: "virtual",
          mips: "provided",
          target: "bc5-rg",
          addressU,
          addressV,
          alphaScales: [],
          constants: [null, null, 0, 255]
        }
      ],
      items: makeVirtualItems()
    };
    const sharedLocs = makeLocations(sharedOprtItems);
    const normalSource = ImageTextureSource.fromDirectory(
      `oprc:${key}:normal`,
      "https://local.invalid/oprc/",
      normalDir,
      sharedLocs
    );
    normalSource.setRangeReader(rangeReader);

    // 3. ORM Data-RGB (Plane 0 = data-rgb virtual oprc-procedural-bc)
    const ormDir: ImageTextureDirectory = {
      schemaVersion: 6,
      sourceRevision: sha256HexSync(new TextEncoder().encode(`${revSeed}:orm`)),
      recipe: recipeHash,
      width: base.logicalW,
      height: base.logicalH,
      mipCount,
      quality: "high",
      logicalSemantic: "data-rgb",
      planes: [
        {
          semantic: "data-rgb",
          mode: "virtual",
          mips: "provided",
          target: "bc7-rgb",
          addressU,
          addressV,
          alphaScales: [],
          constants: [null, null, null, 255]
        }
      ],
      items: makeVirtualItems()
    };
    const ormSource = ImageTextureSource.fromDirectory(
      `oprc:${key}:orm`,
      "https://local.invalid/oprc/",
      ormDir,
      sharedLocs
    );
    ormSource.setRangeReader(rangeReader);

    allSources.push(albedoSource, normalSource, ormSource);
    builtTriples.set(key, {
      albedoSource,
      normalSource,
      ormSource,
      emissiveSource: builtEmissiveByCanon.get(canonicalKey) ?? null,
      diffuseScale: base.diffuseScale,
      roughnessFactor: base.roughnessFactor,
      metallicFactor: base.metallicFactor,
      exactCoverageCutoff: needsExactCoverage ? cutoff : null
    });
  }

  const makeBoundTexture = (source: ImageTextureSource): Texture => Texture.fromImageSource(source);

  const materials: StandardMaterial[] = new Array(materialsMeta.length);
  for (let mi = 0; mi < materialsMeta.length; mi++) {
    const meta = materialsMeta[mi]!;
    const mat = new StandardMaterial();
    mat.name = meta.name || `OPRC_Material_${mi}`;

    if (meta.alpha_mode === "MASK") {
      mat.transparency_mode = TransparencyMode.AlphaTested;
      mat.alpha_cutoff = Number.isFinite(meta.alpha_cutoff) ? meta.alpha_cutoff : 0.5;
      mat.draw_side = DrawSide.Double;
    } else if (meta.alpha_mode === "BLEND") {
      mat.transparency_mode = TransparencyMode.Transparent;
      mat.draw_side = DrawSide.Double;
    } else {
      mat.transparency_mode = TransparencyMode.Opaque;
      mat.draw_side = DrawSide.Front;
    }

    const binding = metaBindings[mi];
    const triple = binding ? builtTriples.get(binding.tripleKey) : undefined;
    if (binding && triple) {
      mat.texture_albedo = makeBoundTexture(triple.albedoSource);
      mat.texture_normal = makeBoundTexture(triple.normalSource);
      mat.texture_orm = makeBoundTexture(triple.ormSource);
      const ef0 = meta.emi_factor[0] ?? 0;
      const ef1 = meta.emi_factor[1] ?? 0;
      const ef2 = meta.emi_factor[2] ?? 0;
      const hasEmissive = ef0 > 1e-4 || ef1 > 1e-4 || ef2 > 1e-4;
      if (triple.emissiveSource && hasEmissive) {
        mat.texture_emissive = makeBoundTexture(triple.emissiveSource);
      }
      if (triple.exactCoverageCutoff !== null) {
        mat.alpha_cutoff = triple.exactCoverageCutoff;
      }
      mat.diffuse_color = new Color(
        Math.min(1, Math.max(0, binding.remBaseFactor[0] * triple.diffuseScale[0])),
        Math.min(1, Math.max(0, binding.remBaseFactor[1] * triple.diffuseScale[1])),
        Math.min(1, Math.max(0, binding.remBaseFactor[2] * triple.diffuseScale[2])),
        triple.exactCoverageCutoff !== null ? 1 : (meta.base_factor[3] ?? 1)
      );
      mat.roughness_factor = binding.overrideRoughness ?? triple.roughnessFactor;
      mat.metallic_factor = binding.overrideMetallic ?? triple.metallicFactor;
      if (hasEmissive) {
        mat.emissive_factor = new Color(ef0, ef1, ef2);
      }
    } else {
      const [br, bg, bb, rough, metal] = specGlossToMetalRough(
        meta.base_factor[0] ?? 0.8,
        meta.base_factor[1] ?? 0.8,
        meta.base_factor[2] ?? 0.8,
        meta.spec_factor[0] ?? 0.04,
        meta.spec_factor[1] ?? 0.04,
        meta.spec_factor[2] ?? 0.04,
        meta.gloss_factor ?? 0.5
      );
      mat.diffuse_color = new Color(br, bg, bb, meta.base_factor[3] ?? 1);
      mat.roughness_factor = rough;
      mat.metallic_factor = metal;
      mat.emissive_factor = new Color(
        meta.emi_factor[0] ?? 0,
        meta.emi_factor[1] ?? 0,
        meta.emi_factor[2] ?? 0
      );
    }

    materials[mi] = mat;
  }

  let disposed = false;
  return {
    materials,
    sources: allSources,
    stats: {
      containerMaterialPackets: container.tilingPackets.size + container.propPackets.size,
      matchedTexturedSlots,
      uniqueMaterialSets: builtTriples.size,
      totalOprtTiles,
      totalOprtBytes: totalSlabBytes,
      buildMs: performance.now() - t0
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const src of allSources) {
        src.close();
      }
      slab = null;
    }
  };
}

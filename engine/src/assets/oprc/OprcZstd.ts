/**
 * Self-contained RFC-8878 Zstandard frame decompressor for OEG-PROC (`.oprc.pak`) streams.
 *
 * Why separate from `GeometryZstd.ts`:
 * - `GeometryZstd.ts` (`geometry_zstd.wasm`) intentionally enforces a `<= 512 KiB` single-page
 *   cap, `4 MiB` fixed heap, and mandatory content checksum for individual VG/VT pages.
 * - Multi-section `.oprc.pak` containers (`GEOM551`: `TOPO`, `POS3`, `UV2D`, `NRM3`) pack whole-scene
 *   columnar streams up to `4.6 MiB` uncompressed without per-frame checksums.
 * - This pure TypeScript decoder runs identically in Browser Main Thread, Web Workers, and Node.js
 *   with zero external native/WASM dependencies.
 */

const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MASK = 0xfffffff0;
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50;

interface FseEntry {
  readonly newState: number;
  readonly symbol: number;
  readonly nbBits: number;
}

interface FseTable {
  readonly accuracyLog: number;
  readonly entries: readonly FseEntry[];
}

interface SeqEntry {
  readonly newState: number;
  readonly baseValue: number;
  readonly extraBits: number;
  readonly nbBits: number;
}

interface SeqTable {
  readonly accuracyLog: number;
  readonly entries: readonly SeqEntry[];
}

interface HufTable {
  readonly maxBits: number;
  readonly symbols: Uint8Array;
  readonly numBits: Uint8Array;
}

const LL_BASE = new Uint32Array([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  16, 18, 20, 22, 24, 28, 32, 40, 48, 64, 128, 256, 512, 1024, 2048, 4096,
  8192, 16384, 32768, 65536
]);
const LL_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12,
  13, 14, 15, 16
]);

const ML_BASE = new Uint32Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18,
  19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34,
  35, 37, 39, 41, 43, 47, 51, 59, 67, 83, 99, 131, 259, 515, 1027, 2051,
  4099, 8195, 16387, 32771, 65539
]);
const ML_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11,
  12, 13, 14, 15, 16
]);

const LL_DEFAULT_DIST = [
  4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1,
  2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1,
  -1, -1, -1, -1
];
const ML_DEFAULT_DIST = [
  1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1,
  -1, -1, -1, -1, -1
];
const OF_DEFAULT_DIST = [
  1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1
];

function highBit32(v: number): number {
  return 31 - Math.clz32(v);
}

class ForwardBitReader {
  private bitPos = 0;
  constructor(
    private readonly src: Uint8Array,
    private readonly baseOffset: number,
    private readonly byteLen: number
  ) {}

  readBits(n: number): number {
    if (n === 0) return 0;
    const byteIdx = this.bitPos >>> 3;
    const bitOff = this.bitPos & 7;
    this.bitPos += n;
    let val = 0;
    const maxB = this.byteLen;
    for (let k = 0; k < 4; k++) {
      const idx = byteIdx + k;
      if (idx < maxB) {
        val |= this.src[this.baseOffset + idx]! << (k * 8);
      }
    }
    return (val >>> bitOff) & ((1 << n) - 1);
  }

  peekBits(n: number): number {
    if (n === 0) return 0;
    const byteIdx = this.bitPos >>> 3;
    const bitOff = this.bitPos & 7;
    let val = 0;
    const maxB = this.byteLen;
    for (let k = 0; k < 4; k++) {
      const idx = byteIdx + k;
      if (idx < maxB) {
        val |= this.src[this.baseOffset + idx]! << (k * 8);
      }
    }
    return (val >>> bitOff) & ((1 << n) - 1);
  }

  consumeBits(n: number): void {
    this.bitPos += n;
  }

  bytesConsumed(): number {
    return (this.bitPos + 7) >>> 3;
  }
}

class BackwardBitReader {
  private bitCursor: number;

  constructor(
    private readonly src: Uint8Array,
    private readonly baseOffset: number,
    byteLen: number
  ) {
    if (byteLen <= 0) {
      throw new Error("Zstd empty backward bitstream");
    }
    const lastByte = src[baseOffset + byteLen - 1]!;
    if (lastByte === 0) {
      throw new Error("Zstd corrupted backward bitstream padding (zero sentinel)");
    }
    const highestBit = highBit32(lastByte);
    this.bitCursor = (byteLen - 1) * 8 + highestBit;
  }

  get remainingBits(): number {
    return this.bitCursor;
  }

  readBits(n: number): number {
    if (n === 0) return 0;
    this.bitCursor -= n;
    const pos = this.bitCursor;
    if (pos >= 0) {
      return this.extractAt(pos, n);
    }
    // Zero-padded underflow allowed on terminal FSE/HUF table transitions per RFC-8878
    const avail = n + pos;
    if (avail <= 0) return 0;
    return this.extractAt(0, avail) << -pos;
  }

  peekBits(n: number): number {
    if (n === 0) return 0;
    const pos = this.bitCursor - n;
    if (pos >= 0) {
      return this.extractAt(pos, n);
    }
    const avail = n + pos;
    if (avail <= 0) return 0;
    return this.extractAt(0, avail) << -pos;
  }

  consumeBits(n: number): void {
    this.bitCursor -= n;
  }

  private extractAt(bitPos: number, n: number): number {
    const byteIdx = bitPos >>> 3;
    const bitOff = bitPos & 7;
    // Up to 24-25 bits needed => 4 bytes cover bitOff + n <= 31; 5 bytes cover up to 32.
    const b0 = this.src[this.baseOffset + byteIdx] ?? 0;
    const b1 = this.src[this.baseOffset + byteIdx + 1] ?? 0;
    const b2 = this.src[this.baseOffset + byteIdx + 2] ?? 0;
    const b3 = this.src[this.baseOffset + byteIdx + 3] ?? 0;
    const lo = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
    if (bitOff + n <= 32) {
      const mask = n === 32 ? 0xffffffff : (1 << n) - 1;
      return ((lo >>> bitOff) & mask) >>> 0;
    }
    const b4 = this.src[this.baseOffset + byteIdx + 4] ?? 0;
    const partLo = lo >>> bitOff;
    const partHi = b4 << (32 - bitOff);
    const mask = n === 32 ? 0xffffffff : (1 << n) - 1;
    return ((partLo | partHi) & mask) >>> 0;
  }
}

function buildFseTable(normCounts: readonly number[], accuracyLog: number): FseTable {
  const tableSize = 1 << accuracyLog;
  const symbols = new Uint8Array(tableSize);
  let highThreshold = tableSize - 1;
  for (let s = 0; s < normCounts.length; s++) {
    if (normCounts[s] === -1) {
      symbols[highThreshold--] = s;
    }
  }
  const step = (tableSize >>> 1) + (tableSize >>> 3) + 3;
  const mask = tableSize - 1;
  let pos = 0;
  for (let s = 0; s < normCounts.length; s++) {
    const c = normCounts[s]!;
    if (c <= 0) continue;
    for (let i = 0; i < c; i++) {
      symbols[pos] = s;
      do {
        pos = (pos + step) & mask;
      } while (pos > highThreshold);
    }
  }
  if (pos !== 0) {
    throw new Error("Zstd FSE table position did not wrap cleanly to zero");
  }
  const nextState = new Uint16Array(normCounts.length);
  for (let s = 0; s < normCounts.length; s++) {
    const c = normCounts[s]!;
    nextState[s] = c > 0 ? c : 1;
  }
  const entries: FseEntry[] = new Array(tableSize);
  for (let i = 0; i < tableSize; i++) {
    const sym = symbols[i]!;
    const st = nextState[sym]!;
    nextState[sym] = st + 1;
    const nbBits = accuracyLog - highBit32(st);
    const newState = (st << nbBits) - tableSize;
    entries[i] = { newState, symbol: sym, nbBits };
  }
  return { accuracyLog, entries };
}

function readFseDistribution(
  src: Uint8Array,
  offset: number,
  maxBytes: number,
  maxSymbol: number,
  maxAccuracyLog: number
): { readonly table: FseTable; readonly bytesRead: number } {
  const reader = new ForwardBitReader(src, offset, maxBytes);
  const accuracyLog = reader.readBits(4) + 5;
  if (accuracyLog > maxAccuracyLog) {
    throw new Error(`Zstd FSE accuracyLog ${accuracyLog} exceeds ${maxAccuracyLog}`);
  }
  let remaining = (1 << accuracyLog) + 1;
  let threshold = 1 << accuracyLog;
  let nbBits = accuracyLog + 1;
  const counts: number[] = [];
  let sym = 0;
  let prevZero = false;
  while (remaining > 1 && sym <= maxSymbol) {
    if (prevZero) {
      let repeat = 0;
      for (;;) {
        const twoBits = reader.readBits(2);
        repeat += twoBits;
        if (twoBits < 3) break;
      }
      while (repeat > 0 && sym <= maxSymbol) {
        counts.push(0);
        sym++;
        repeat--;
      }
      prevZero = false;
      if (sym > maxSymbol) break;
    }
    const maxSmall = 2 * threshold - 1 - remaining;
    const low = reader.peekBits(nbBits - 1);
    let count: number;
    if (low < maxSmall) {
      reader.consumeBits(nbBits - 1);
      count = low;
    } else {
      let full = reader.readBits(nbBits);
      if (full >= threshold) full -= maxSmall;
      count = full;
    }
    count -= 1;
    if (count >= 0) {
      remaining -= count === 0 ? 0 : count;
    } else {
      remaining -= 1;
    }
    counts.push(count);
    sym++;
    prevZero = count === 0;
    while (remaining < threshold && nbBits > 1) {
      nbBits--;
      threshold >>>= 1;
    }
  }
  if (remaining !== 1) {
    throw new Error(`Zstd FSE normalized counts malformed (remaining=${remaining})`);
  }
  return {
    table: buildFseTable(counts, accuracyLog),
    bytesRead: reader.bytesConsumed()
  };
}

function fseToSeqTable(
  fse: FseTable,
  kind: "ll" | "ml" | "of"
): SeqTable {
  const entries: SeqEntry[] = new Array(fse.entries.length);
  for (let i = 0; i < fse.entries.length; i++) {
    const e = fse.entries[i]!;
    let baseValue = 0;
    let extraBits = 0;
    if (kind === "ll") {
      if (e.symbol >= LL_BASE.length) throw new Error("Zstd invalid LL symbol");
      baseValue = LL_BASE[e.symbol]!;
      extraBits = LL_EXTRA[e.symbol]!;
    } else if (kind === "ml") {
      if (e.symbol >= ML_BASE.length) throw new Error("Zstd invalid ML symbol");
      baseValue = ML_BASE[e.symbol]!;
      extraBits = ML_EXTRA[e.symbol]!;
    } else {
      if (e.symbol > 31) throw new Error("Zstd invalid OF symbol");
      baseValue = 1 << e.symbol;
      extraBits = e.symbol;
    }
    entries[i] = {
      newState: e.newState,
      baseValue,
      extraBits,
      nbBits: e.nbBits
    };
  }
  return { accuracyLog: fse.accuracyLog, entries };
}

function buildRleSeqTable(symbol: number, kind: "ll" | "ml" | "of"): SeqTable {
  let baseValue = 0;
  let extraBits = 0;
  if (kind === "ll") {
    baseValue = LL_BASE[symbol]!;
    extraBits = LL_EXTRA[symbol]!;
  } else if (kind === "ml") {
    baseValue = ML_BASE[symbol]!;
    extraBits = ML_EXTRA[symbol]!;
  } else {
    baseValue = 1 << symbol;
    extraBits = symbol;
  }
  return {
    accuracyLog: 0,
    entries: [{ newState: 0, baseValue, extraBits, nbBits: 0 }]
  };
}

const PREDEFINED_LL = fseToSeqTable(buildFseTable(LL_DEFAULT_DIST, 6), "ll");
const PREDEFINED_ML = fseToSeqTable(buildFseTable(ML_DEFAULT_DIST, 6), "ml");
const PREDEFINED_OF = fseToSeqTable(buildFseTable(OF_DEFAULT_DIST, 5), "of");

function buildHufTableFromWeights(weights: Uint8Array, count: number): HufTable {
  let weightSum = 0;
  for (let i = 0; i < count; i++) {
    const w = weights[i]!;
    if (w > 0) {
      weightSum += 1 << (w - 1);
    }
  }
  if (weightSum <= 0) {
    throw new Error("Zstd invalid empty Huffman weight table");
  }
  const maxBits = highBit32(weightSum) + 1;
  if (maxBits > 11) {
    throw new Error(`Zstd Huffman maxBits ${maxBits} exceeds 11`);
  }
  const totalPower = 1 << maxBits;
  const rem = totalPower - weightSum;
  if (rem <= 0 || (rem & (rem - 1)) !== 0) {
    throw new Error("Zstd Huffman weights do not complete power of two");
  }
  const lastWeight = highBit32(rem) + 1;
  const fullCount = count + 1;
  const allWeights = new Uint8Array(fullCount);
  allWeights.set(weights.subarray(0, count));
  allWeights[count] = lastWeight;

  const rankCount = new Uint16Array(maxBits + 2);
  for (let i = 0; i < fullCount; i++) {
    const w = allWeights[i]!;
    if (w > 0) rankCount[w]!++;
  }

  const tableSize = 1 << maxBits;
  const symbols = new Uint8Array(tableSize);
  const numBits = new Uint8Array(tableSize);

  const rankStart = new Uint32Array(maxBits + 2);
  let nextCode = 0;
  for (let w = 1; w <= maxBits; w++) {
    rankStart[w] = nextCode;
    nextCode += rankCount[w]! * (1 << (w - 1));
  }
  if (nextCode !== tableSize) {
    throw new Error("Zstd Huffman canonical code space mismatch");
  }

  for (let sym = 0; sym < fullCount; sym++) {
    const w = allWeights[sym]!;
    if (w === 0) continue;
    const nBits = maxBits + 1 - w;
    const span = 1 << (w - 1);
    const start = rankStart[w]!;
    rankStart[w] = start + span;
    symbols.fill(sym, start, start + span);
    numBits.fill(nBits, start, start + span);
  }
  return { maxBits, symbols, numBits };
}

function readHuffmanTree(
  src: Uint8Array,
  offset: number,
  maxBytes: number
): { readonly table: HufTable; readonly bytesRead: number } {
  const headerByte = src[offset]!;
  if (headerByte >= 128) {
    const numWeights = headerByte - 127;
    const byteCount = (numWeights + 1) >>> 1;
    if (1 + byteCount > maxBytes) {
      throw new Error("Zstd direct Huffman header truncated");
    }
    const weights = new Uint8Array(numWeights);
    for (let i = 0; i < numWeights; i++) {
      const b = src[offset + 1 + (i >>> 1)]!;
      weights[i] = (i & 1) === 0 ? b >>> 4 : b & 0x0f;
    }
    return {
      table: buildHufTableFromWeights(weights, numWeights),
      bytesRead: 1 + byteCount
    };
  }

  const compressedBytes = headerByte;
  if (1 + compressedBytes > maxBytes) {
    throw new Error("Zstd FSE Huffman header truncated");
  }
  const { table: fse, bytesRead } = readFseDistribution(src, offset + 1, compressedBytes, 12, 6);
  const streamBytes = compressedBytes - bytesRead;
  const br = new BackwardBitReader(src, offset + 1 + bytesRead, streamBytes);
  let state1 = br.readBits(fse.accuracyLog);
  let state2 = br.readBits(fse.accuracyLog);
  const weights = new Uint8Array(256);
  let count = 0;

  for (;;) {
    const e1 = fse.entries[state1]!;
    weights[count++] = e1.symbol;
    if (br.remainingBits < 0) break;
    state1 = e1.newState + br.readBits(e1.nbBits);
    if (br.remainingBits < 0) {
      weights[count++] = fse.entries[state2]!.symbol;
      break;
    }

    const e2 = fse.entries[state2]!;
    weights[count++] = e2.symbol;
    if (br.remainingBits < 0) break;
    state2 = e2.newState + br.readBits(e2.nbBits);
    if (br.remainingBits < 0) {
      weights[count++] = fse.entries[state1]!.symbol;
      break;
    }
    if (count >= 255) break;
  }

  return {
    table: buildHufTableFromWeights(weights, count),
    bytesRead: 1 + compressedBytes
  };
}

function decodeHufStream(
  src: Uint8Array,
  offset: number,
  byteLen: number,
  huf: HufTable,
  out: Uint8Array,
  outOffset: number,
  outLen: number
): void {
  const br = new BackwardBitReader(src, offset, byteLen);
  const maxBits = huf.maxBits;
  const symbols = huf.symbols;
  const numBits = huf.numBits;
  for (let i = 0; i < outLen; i++) {
    const idx = br.peekBits(maxBits);
    out[outOffset + i] = symbols[idx]!;
    br.consumeBits(numBits[idx]!);
  }
}

/**
 * Decompresses an arbitrary-size RFC-8878 Zstandard frame into a `Uint8Array`.
 */
export function decompressOprcZstd(src: Uint8Array): Uint8Array {
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength);
  let pos = 0;
  const chunks: Uint8Array[] = [];
  let singleOut: Uint8Array | null = null;
  let outPos = 0;

  while (pos < src.byteLength) {
    if (pos + 4 > src.byteLength) {
      throw new Error("Zstd frame header truncated");
    }
    const magic = view.getUint32(pos, true);
    pos += 4;
    if ((magic & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC) {
      const skipLen = view.getUint32(pos, true);
      pos += 4 + skipLen;
      continue;
    }
    if (magic !== ZSTD_MAGIC) {
      throw new Error(`Invalid Zstd frame magic: 0x${magic.toString(16)}`);
    }

    const fhd = src[pos++]!;
    const fcsFlag = fhd >>> 6;
    const singleSegment = ((fhd >>> 5) & 1) !== 0;
    const contentChecksum = ((fhd >>> 2) & 1) !== 0;
    const dictIdFlag = fhd & 3;

    let windowSize = 0;
    if (!singleSegment) {
      const wd = src[pos++]!;
      const exp = wd >>> 3;
      const mant = wd & 7;
      const base = 2 ** (10 + exp);
      windowSize = base + (base / 8) * mant;
    }
    const dictBytes = dictIdFlag === 0 ? 0 : 1 << (dictIdFlag - 1);
    if (dictBytes > 0) {
      let dictId = 0;
      for (let i = 0; i < dictBytes; i++) dictId |= src[pos + i]! << (i * 8);
      pos += dictBytes;
      if (dictId !== 0) {
        throw new Error("Zstd external dictionaries are not supported in OPRC frames");
      }
    }

    let frameContentSize = -1;
    const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : 1 << fcsFlag;
    if (fcsBytes === 1) {
      frameContentSize = src[pos++]!;
    } else if (fcsBytes === 2) {
      frameContentSize = view.getUint16(pos, true) + 256;
      pos += 2;
    } else if (fcsBytes === 4) {
      frameContentSize = view.getUint32(pos, true);
      pos += 4;
    } else if (fcsBytes === 8) {
      const lo = view.getUint32(pos, true);
      const hi = view.getUint32(pos + 4, true);
      frameContentSize = hi * 4294967296 + lo;
      pos += 8;
    }
    if (singleSegment && frameContentSize >= 0) {
      windowSize = frameContentSize;
    }

    const initialCap =
      frameContentSize >= 0
        ? frameContentSize
        : Math.min(Math.max(windowSize, 65536), 16 * 1024 * 1024);
    let out = new Uint8Array(Math.max(initialCap, 64));
    let dst = 0;
    const ensureOut = (extra: number): void => {
      if (dst + extra <= out.byteLength) return;
      let nextCap = out.byteLength * 2;
      while (nextCap < dst + extra) nextCap *= 2;
      const grown = new Uint8Array(nextCap);
      grown.set(out.subarray(0, dst));
      out = grown;
    };

    let rep0 = 1;
    let rep1 = 4;
    let rep2 = 8;
    let prevHuf: HufTable | null = null;
    let prevLL: SeqTable | null = null;
    let prevOF: SeqTable | null = null;
    let prevML: SeqTable | null = null;
    let litScratch = new Uint8Array(131072);

    for (;;) {
      if (pos + 3 > src.byteLength) {
        throw new Error("Zstd block header truncated");
      }
      const bh = src[pos]! | (src[pos + 1]! << 8) | (src[pos + 2]! << 16);
      pos += 3;
      const lastBlock = (bh & 1) !== 0;
      const blockType = (bh >>> 1) & 3;
      const blockSize = bh >>> 3;

      if (blockType === 0) {
        // Raw_Block
        ensureOut(blockSize);
        out.set(src.subarray(pos, pos + blockSize), dst);
        dst += blockSize;
        pos += blockSize;
      } else if (blockType === 1) {
        // RLE_Block
        const byteVal = src[pos++]!;
        ensureOut(blockSize);
        out.fill(byteVal, dst, dst + blockSize);
        dst += blockSize;
      } else if (blockType === 2) {
        // Compressed_Block
        const blockEnd = pos + blockSize;
        let cur = pos;

        // 1. Literals Section
        const lb0 = src[cur]!;
        const litType = lb0 & 3;
        const sizeFmt = (lb0 >>> 2) & 3;
        let regenSize = 0;
        let compSize = 0;
        let numStreams = 1;

        if (litType === 0 || litType === 1) {
          if (sizeFmt === 0 || sizeFmt === 2) {
            regenSize = lb0 >>> 3;
            cur += 1;
          } else if (sizeFmt === 1) {
            regenSize = (lb0 >>> 4) | (src[cur + 1]! << 4);
            cur += 2;
          } else {
            regenSize = (lb0 >>> 4) | (src[cur + 1]! << 4) | (src[cur + 2]! << 12);
            cur += 3;
          }
        } else {
          if (sizeFmt === 0) {
            numStreams = 1;
            regenSize = (lb0 >>> 4) | ((src[cur + 1]! & 0x3f) << 4);
            compSize = (src[cur + 1]! >>> 6) | (src[cur + 2]! << 2);
            cur += 3;
          } else if (sizeFmt === 1) {
            numStreams = 4;
            regenSize = (lb0 >>> 4) | ((src[cur + 1]! & 0x3f) << 4);
            compSize = (src[cur + 1]! >>> 6) | (src[cur + 2]! << 2);
            cur += 3;
          } else if (sizeFmt === 2) {
            numStreams = 4;
            regenSize = (lb0 >>> 4) | (src[cur + 1]! << 4) | ((src[cur + 2]! & 3) << 12);
            compSize = (src[cur + 2]! >>> 2) | (src[cur + 3]! << 6);
            cur += 4;
          } else {
            numStreams = 4;
            regenSize = (lb0 >>> 4) | (src[cur + 1]! << 4) | ((src[cur + 2]! & 0x3f) << 12);
            compSize = (src[cur + 2]! >>> 6) | (src[cur + 3]! << 2) | (src[cur + 4]! << 10);
            cur += 5;
          }
        }

        if (regenSize > litScratch.byteLength) {
          litScratch = new Uint8Array(Math.max(regenSize, litScratch.byteLength * 2));
        }

        if (litType === 0) {
          litScratch.set(src.subarray(cur, cur + regenSize), 0);
          cur += regenSize;
        } else if (litType === 1) {
          litScratch.fill(src[cur++]!, 0, regenSize);
        } else {
          const litEnd = cur + compSize;
          let huf: HufTable;
          if (litType === 2) {
            const parsed = readHuffmanTree(src, cur, compSize);
            huf = parsed.table;
            prevHuf = huf;
            cur += parsed.bytesRead;
          } else {
            if (!prevHuf) throw new Error("Zstd Treeless_Literals_Block without prior Huffman tree");
            huf = prevHuf;
          }
          const remBytes = litEnd - cur;
          if (numStreams === 1) {
            decodeHufStream(src, cur, remBytes, huf, litScratch, 0, regenSize);
          } else {
            const s1Len = view.getUint16(cur, true);
            const s2Len = view.getUint16(cur + 2, true);
            const s3Len = view.getUint16(cur + 4, true);
            const s4Len = remBytes - 6 - s1Len - s2Len - s3Len;
            if (s4Len < 0) throw new Error("Zstd 4-stream Huffman jump table overflow");
            const part = (regenSize + 3) >>> 2;
            const part4 = regenSize - part * 3;
            let sOff = cur + 6;
            decodeHufStream(src, sOff, s1Len, huf, litScratch, 0, part);
            sOff += s1Len;
            decodeHufStream(src, sOff, s2Len, huf, litScratch, part, part);
            sOff += s2Len;
            decodeHufStream(src, sOff, s3Len, huf, litScratch, part * 2, part);
            sOff += s3Len;
            decodeHufStream(src, sOff, s4Len, huf, litScratch, part * 3, part4);
          }
          cur = litEnd;
        }

        // 2. Sequences Section
        let numSeq = 0;
        const sb0 = src[cur++]!;
        if (sb0 === 0) {
          numSeq = 0;
        } else if (sb0 < 128) {
          numSeq = sb0;
        } else if (sb0 < 255) {
          numSeq = ((sb0 - 128) << 8) + src[cur++]!;
        } else {
          numSeq = src[cur]! + (src[cur + 1]! << 8) + 0x7f00;
          cur += 2;
        }

        let litPtr = 0;
        if (numSeq > 0) {
          const modes = src[cur++]!;
          const llMode = (modes >>> 6) & 3;
          const ofMode = (modes >>> 4) & 3;
          const mlMode = (modes >>> 2) & 3;
          if ((modes & 3) !== 0) {
            throw new Error("Zstd reserved sequence mode bits nonzero");
          }

          const resolveTable = (
            mode: number,
            kind: "ll" | "ml" | "of",
            predefined: SeqTable,
            prev: SeqTable | null,
            maxSym: number,
            maxLog: number
          ): SeqTable => {
            if (mode === 0) return predefined;
            if (mode === 1) return buildRleSeqTable(src[cur++]!, kind);
            if (mode === 2) {
              const parsed = readFseDistribution(src, cur, blockEnd - cur, maxSym, maxLog);
              cur += parsed.bytesRead;
              return fseToSeqTable(parsed.table, kind);
            }
            if (!prev) throw new Error(`Zstd Repeat_Mode without previous ${kind} table`);
            return prev;
          };

          const tabLL = resolveTable(llMode, "ll", PREDEFINED_LL, prevLL, 35, 9);
          const tabOF = resolveTable(ofMode, "of", PREDEFINED_OF, prevOF, 31, 8);
          const tabML = resolveTable(mlMode, "ml", PREDEFINED_ML, prevML, 52, 9);
          prevLL = tabLL;
          prevOF = tabOF;
          prevML = tabML;

          const seqBr = new BackwardBitReader(src, cur, blockEnd - cur);
          let stLL = seqBr.readBits(tabLL.accuracyLog);
          let stOF = seqBr.readBits(tabOF.accuracyLog);
          let stML = seqBr.readBits(tabML.accuracyLog);

          for (let i = 0; i < numSeq; i++) {
            const eLL = tabLL.entries[stLL]!;
            const eML = tabML.entries[stML]!;
            const eOF = tabOF.entries[stOF]!;

            const ofVal = eOF.baseValue + seqBr.readBits(eOF.extraBits);
            const mlVal = eML.baseValue + seqBr.readBits(eML.extraBits);
            const llVal = eLL.baseValue + seqBr.readBits(eLL.extraBits);

            if (i + 1 < numSeq) {
              stLL = eLL.newState + seqBr.readBits(eLL.nbBits);
              stML = eML.newState + seqBr.readBits(eML.nbBits);
              stOF = eOF.newState + seqBr.readBits(eOF.nbBits);
            }

            let offset: number;
            if (ofVal > 3) {
              offset = ofVal - 3;
              rep2 = rep1;
              rep1 = rep0;
              rep0 = offset;
            } else {
              const adj = llVal === 0 ? ofVal + 1 : ofVal;
              if (adj === 1) {
                offset = rep0;
              } else if (adj === 2) {
                offset = rep1;
                rep1 = rep0;
                rep0 = offset;
              } else if (adj === 3) {
                offset = rep2;
                rep2 = rep1;
                rep1 = rep0;
                rep0 = offset;
              } else {
                offset = rep0 - 1;
                if (offset <= 0) throw new Error("Zstd invalid zero repeat-offset-1");
                rep2 = rep1;
                rep1 = rep0;
                rep0 = offset;
              }
            }

            ensureOut(llVal + mlVal);
            if (llVal > 0) {
              out.set(litScratch.subarray(litPtr, litPtr + llVal), dst);
              litPtr += llVal;
              dst += llVal;
            }
            let matchSrc = dst - offset;
            if (matchSrc < 0) {
              throw new Error(`Zstd match offset ${offset} exceeds output history ${dst}`);
            }
            if (offset >= mlVal) {
              out.copyWithin(dst, matchSrc, matchSrc + mlVal);
              dst += mlVal;
            } else {
              for (let m = 0; m < mlVal; m++) {
                out[dst++] = out[matchSrc++]!;
              }
            }
          }
        }

        const tailLit = regenSize - litPtr;
        if (tailLit > 0) {
          ensureOut(tailLit);
          out.set(litScratch.subarray(litPtr, regenSize), dst);
          dst += tailLit;
        }
        pos = blockEnd;
      } else {
        throw new Error("Zstd reserved blockType 3");
      }

      if (lastBlock) break;
    }

    if (contentChecksum) {
      pos += 4;
    }
    if (frameContentSize >= 0 && dst !== frameContentSize) {
      throw new Error(`Zstd frame content size mismatch: expected ${frameContentSize}, got ${dst}`);
    }
    const frameResult = dst === out.byteLength ? out : out.subarray(0, dst);
    if (pos >= src.byteLength && chunks.length === 0) {
      singleOut = frameResult;
      outPos = dst;
      break;
    }
    chunks.push(frameResult);
    outPos += dst;
  }

  if (singleOut) return singleOut;
  const merged = new Uint8Array(outPos);
  let cursor = 0;
  for (const c of chunks) {
    merged.set(c, cursor);
    cursor += c.byteLength;
  }
  return merged;
}

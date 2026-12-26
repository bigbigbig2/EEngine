/**
 * Canonical GPU Query Queue ABI (Architecture §5.1 / R2.02):
 *
 * - `QueryHeader` (64 B / 16 u32 per wave): tracks wave identity, layout epoch,
 *   input/continuation queue ranges, indirect args offset, overflow count, and
 *   mutually exclusive wave conservation counters:
 *     `count === resolved + continued + explicitUnresolved`
 *     `headers[w + 1].count === headers[w].continued`
 * - `QueryContinuationItem` (64 B / 16 u32): preserves `requestId`, `bestT`,
 *   best candidate identity, unvisited traversal interval `[near, min(worldBoxY, bestT)]`,
 *   TLAS bitstack cursor, BLAS node/tri groups, and lossless global spill-stack head.
 *   Final flags word: low1 inBlas, high31 remaining actual per-instance structural record budget.
 * - `QuerySpillEntry` (8 B / 2 u32): linked stack node `(nodeGroup, prevSpillIdx)`.
 */

export const QUERY_KIND = {
  CLOSEST_HIT: 1,
  ANY_HIT: 2,
  ALPHA_CANDIDATE: 3,
  SHADOW: 4
} as const;

export type QueryKind = (typeof QUERY_KIND)[keyof typeof QUERY_KIND];

export const QUERY_HEADER_WORDS = 16;
export const QUERY_HEADER_BYTES = QUERY_HEADER_WORDS * 4;

export const QUERY_HEADER_WORD_OFFSETS = {
  kind: 0,
  layoutEpoch: 1,
  base: 2,
  count: 3,
  capacity: 4,
  continuationBase: 5,
  argsOffset: 6,
  overflow: 7,
  resolved: 8,
  continued: 9,
  explicitUnresolved: 10,
  spillUsed: 11,
  spillCapacity: 12,
  waveIndex: 13,
  maxWaves: 14,
  flags: 15
} as const;

export const QUERY_HEADER_FLAGS = {
  indirectWave0: 1 << 0
} as const;

export const QUERY_CONTINUATION_WORDS = 16;
export const QUERY_CONTINUATION_BYTES = QUERY_CONTINUATION_WORDS * 4;

export const QUERY_SPILL_ENTRY_WORDS = 2;
export const QUERY_SPILL_ENTRY_BYTES = QUERY_SPILL_ENTRY_WORDS * 4;

export const QUERY_WAVE_ARGS_WORDS = 4;
export const QUERY_WAVE_ARGS_BYTES = QUERY_WAVE_ARGS_WORDS * 4;

export const QUERY_MAX_WAVES_DEFAULT = 8;

export interface QueryArenaLayout {
  readonly maxWaves: number;
  readonly contCapacity: number;
  readonly spillCapacity: number;
  readonly headersWordOffset: number;
  readonly spillWordOffset: number;
  readonly contBank0WordOffset: number;
  readonly contBank1WordOffset: number;
  readonly totalWords: number;
  readonly totalBytes: number;
  readonly argsSlotsPerBank: number;
  readonly argsBankBytes: number;
}

export function computeQueryArenaLayout(
  contCapacity: number,
  spillCapacity: number,
  maxWaves = QUERY_MAX_WAVES_DEFAULT
): QueryArenaLayout {
  if (!Number.isSafeInteger(maxWaves) || maxWaves < 1 || maxWaves > 16) {
    throw new RangeError(`Query maxWaves must be in [1, 16], got ${maxWaves}`);
  }
  if (!Number.isSafeInteger(contCapacity) || contCapacity < 0) {
    throw new RangeError(`Query continuation capacity must be >= 0, got ${contCapacity}`);
  }
  if (!Number.isSafeInteger(spillCapacity) || spillCapacity < 0) {
    throw new RangeError(`Query spill capacity must be >= 0, got ${spillCapacity}`);
  }
  const headersWordOffset = 0;
  const spillWordOffset = maxWaves * QUERY_HEADER_WORDS;
  const contBank0WordOffset = spillWordOffset + spillCapacity * QUERY_SPILL_ENTRY_WORDS;
  const contBank1WordOffset = contBank0WordOffset + contCapacity * QUERY_CONTINUATION_WORDS;
  const totalWords = contBank1WordOffset + contCapacity * QUERY_CONTINUATION_WORDS;
  const argsSlotsPerBank = Math.max(1, Math.ceil(maxWaves / 2));
  return {
    maxWaves,
    contCapacity,
    spillCapacity,
    headersWordOffset,
    spillWordOffset,
    contBank0WordOffset,
    contBank1WordOffset,
    totalWords,
    totalBytes: totalWords * 4,
    argsSlotsPerBank,
    argsBankBytes: argsSlotsPerBank * QUERY_WAVE_ARGS_BYTES
  };
}

export function buildQueryHeaderInitWords(
  layout: QueryArenaLayout,
  options: Readonly<{
    readonly kind: QueryKind;
    readonly layoutEpoch: number;
    readonly wave0Count: number;
    readonly indirectWave0?: boolean;
  }>
): Uint32Array<ArrayBuffer> {
  const words = new Uint32Array(layout.maxWaves * QUERY_HEADER_WORDS);
  const indirectFlag = options.indirectWave0 ? QUERY_HEADER_FLAGS.indirectWave0 : 0;
  for (let w = 0; w < layout.maxWaves; w++) {
    const off = w * QUERY_HEADER_WORDS;
    const inBase = w === 0 ? 0 : (w & 1) === 1 ? layout.contBank1WordOffset : layout.contBank0WordOffset;
    const outBase =
      w + 1 < layout.maxWaves
        ? ((w + 1) & 1) === 1
          ? layout.contBank1WordOffset
          : layout.contBank0WordOffset
        : 0;
    const argsSlot = w >>> 1;
    words[off + QUERY_HEADER_WORD_OFFSETS.kind] = options.kind >>> 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.layoutEpoch] = options.layoutEpoch >>> 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.base] = inBase >>> 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.count] = w === 0 && !options.indirectWave0 ? options.wave0Count >>> 0 : 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.capacity] = layout.contCapacity >>> 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.continuationBase] = outBase >>> 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.argsOffset] = (argsSlot * QUERY_WAVE_ARGS_BYTES) >>> 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.overflow] = 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.resolved] = 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.continued] = 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.explicitUnresolved] = 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.spillUsed] = 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.spillCapacity] = layout.spillCapacity >>> 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.waveIndex] = w >>> 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.maxWaves] = layout.maxWaves >>> 0;
    words[off + QUERY_HEADER_WORD_OFFSETS.flags] = indirectFlag >>> 0;
  }
  return words;
}

export function buildQueryWaveArgsInitWords(layout: QueryArenaLayout): Uint32Array<ArrayBuffer> {
  const words = new Uint32Array(layout.argsSlotsPerBank * QUERY_WAVE_ARGS_WORDS);
  for (let s = 0; s < layout.argsSlotsPerBank; s++) {
    const off = s * QUERY_WAVE_ARGS_WORDS;
    words[off] = 0;
    words[off + 1] = 1;
    words[off + 2] = 1;
    words[off + 3] = 0;
  }
  return words;
}

export interface DecodedQueryHeader {
  readonly kind: number;
  readonly layoutEpoch: number;
  readonly base: number;
  readonly count: number;
  readonly capacity: number;
  readonly continuationBase: number;
  readonly argsOffset: number;
  readonly overflow: number;
  readonly resolved: number;
  readonly continued: number;
  readonly explicitUnresolved: number;
  readonly spillUsed: number;
  readonly spillCapacity: number;
  readonly waveIndex: number;
  readonly maxWaves: number;
  readonly flags: number;
}

export function decodeQueryHeader(words: Uint32Array, waveIndex = 0): DecodedQueryHeader {
  const off = waveIndex * QUERY_HEADER_WORDS;
  if (off + QUERY_HEADER_WORDS > words.length) {
    throw new RangeError(`QueryHeader readback truncated at wave ${waveIndex}`);
  }
  return {
    kind: words[off + QUERY_HEADER_WORD_OFFSETS.kind]!,
    layoutEpoch: words[off + QUERY_HEADER_WORD_OFFSETS.layoutEpoch]!,
    base: words[off + QUERY_HEADER_WORD_OFFSETS.base]!,
    count: words[off + QUERY_HEADER_WORD_OFFSETS.count]!,
    capacity: words[off + QUERY_HEADER_WORD_OFFSETS.capacity]!,
    continuationBase: words[off + QUERY_HEADER_WORD_OFFSETS.continuationBase]!,
    argsOffset: words[off + QUERY_HEADER_WORD_OFFSETS.argsOffset]!,
    overflow: words[off + QUERY_HEADER_WORD_OFFSETS.overflow]!,
    resolved: words[off + QUERY_HEADER_WORD_OFFSETS.resolved]!,
    continued: words[off + QUERY_HEADER_WORD_OFFSETS.continued]!,
    explicitUnresolved: words[off + QUERY_HEADER_WORD_OFFSETS.explicitUnresolved]!,
    spillUsed: words[off + QUERY_HEADER_WORD_OFFSETS.spillUsed]!,
    spillCapacity: words[off + QUERY_HEADER_WORD_OFFSETS.spillCapacity]!,
    waveIndex: words[off + QUERY_HEADER_WORD_OFFSETS.waveIndex]!,
    maxWaves: words[off + QUERY_HEADER_WORD_OFFSETS.maxWaves]!,
    flags: words[off + QUERY_HEADER_WORD_OFFSETS.flags]!
  };
}

export function decodeQueryHeaders(words: Uint32Array, maxWaves: number): DecodedQueryHeader[] {
  const out: DecodedQueryHeader[] = [];
  for (let w = 0; w < maxWaves; w++) {
    out.push(decodeQueryHeader(words, w));
  }
  return out;
}

export interface QueryWaveConservationReport {
  readonly valid: boolean;
  readonly totalReceivedWave0: number;
  readonly totalResolved: number;
  readonly totalExplicitUnresolved: number;
  readonly totalContinued: number;
  readonly totalOverflow: number;
  readonly maxWaveReached: number;
  readonly spillUsed: number;
  readonly violations: readonly string[];
}

export function verifyQueryWaveConservation(headers: readonly DecodedQueryHeader[]): QueryWaveConservationReport {
  const violations: string[] = [];
  let totalResolved = 0;
  let totalExplicitUnresolved = 0;
  let totalContinued = 0;
  let totalOverflow = 0;
  let maxWaveReached = 0;

  if (headers.length === 0) {
    return {
      valid: false,
      totalReceivedWave0: 0,
      totalResolved: 0,
      totalExplicitUnresolved: 0,
      totalContinued: 0,
      totalOverflow: 0,
      maxWaveReached: 0,
      spillUsed: 0,
      violations: ["empty headers"]
    };
  }

  for (let w = 0; w < headers.length; w++) {
    const h = headers[w]!;
    if (h.waveIndex !== w) {
      violations.push(`wave ${w}: waveIndex=${h.waveIndex}`);
    }
    const accounted = h.resolved + h.continued + h.explicitUnresolved;
    if (h.count !== accounted) {
      violations.push(
        `wave ${w}: count(${h.count}) !== resolved(${h.resolved}) + continued(${h.continued}) + explicitUnresolved(${h.explicitUnresolved}) = ${accounted}`
      );
    }
    if (w > 0) {
      const prev = headers[w - 1]!;
      if (h.count !== prev.continued) {
        violations.push(`wave ${w}: count(${h.count}) !== prev.continued(${prev.continued})`);
      }
    }
    if (h.count > 0) {
      maxWaveReached = w;
    }
    totalResolved += h.resolved;
    totalExplicitUnresolved += h.explicitUnresolved;
    totalContinued += h.continued;
    totalOverflow += h.overflow;
  }

  const last = headers[headers.length - 1]!;
  if (last.continued !== 0) {
    violations.push(`final wave ${headers.length - 1}: continued(${last.continued}) must be 0`);
  }
  const wave0Count = headers[0]!.count;
  if (totalResolved + totalExplicitUnresolved !== wave0Count) {
    violations.push(
      `totalResolved(${totalResolved}) + totalExplicitUnresolved(${totalExplicitUnresolved}) !== wave0.count(${wave0Count})`
    );
  }

  return {
    valid: violations.length === 0,
    totalReceivedWave0: wave0Count,
    totalResolved,
    totalExplicitUnresolved,
    totalContinued,
    totalOverflow,
    maxWaveReached,
    spillUsed: headers[0]!.spillUsed,
    violations
  };
}

export const QUERY_QUEUE_ABI_WGSL = /* wgsl */ `
const QUERY_HEADER_WORDS: u32 = ${QUERY_HEADER_WORDS}u;
const QUERY_HDR_KIND: u32 = ${QUERY_HEADER_WORD_OFFSETS.kind}u;
const QUERY_HDR_LAYOUT_EPOCH: u32 = ${QUERY_HEADER_WORD_OFFSETS.layoutEpoch}u;
const QUERY_HDR_BASE: u32 = ${QUERY_HEADER_WORD_OFFSETS.base}u;
const QUERY_HDR_COUNT: u32 = ${QUERY_HEADER_WORD_OFFSETS.count}u;
const QUERY_HDR_CAPACITY: u32 = ${QUERY_HEADER_WORD_OFFSETS.capacity}u;
const QUERY_HDR_CONT_BASE: u32 = ${QUERY_HEADER_WORD_OFFSETS.continuationBase}u;
const QUERY_HDR_ARGS_OFFSET: u32 = ${QUERY_HEADER_WORD_OFFSETS.argsOffset}u;
const QUERY_HDR_OVERFLOW: u32 = ${QUERY_HEADER_WORD_OFFSETS.overflow}u;
const QUERY_HDR_RESOLVED: u32 = ${QUERY_HEADER_WORD_OFFSETS.resolved}u;
const QUERY_HDR_CONTINUED: u32 = ${QUERY_HEADER_WORD_OFFSETS.continued}u;
const QUERY_HDR_EXPLICIT_UNRESOLVED: u32 = ${QUERY_HEADER_WORD_OFFSETS.explicitUnresolved}u;
const QUERY_HDR_SPILL_USED: u32 = ${QUERY_HEADER_WORD_OFFSETS.spillUsed}u;
const QUERY_HDR_SPILL_CAPACITY: u32 = ${QUERY_HEADER_WORD_OFFSETS.spillCapacity}u;
const QUERY_HDR_WAVE_INDEX: u32 = ${QUERY_HEADER_WORD_OFFSETS.waveIndex}u;
const QUERY_HDR_MAX_WAVES: u32 = ${QUERY_HEADER_WORD_OFFSETS.maxWaves}u;
const QUERY_HDR_FLAGS: u32 = ${QUERY_HEADER_WORD_OFFSETS.flags}u;
const QUERY_HDR_FLAG_INDIRECT_WAVE0: u32 = ${QUERY_HEADER_FLAGS.indirectWave0}u;
const QUERY_CONT_WORDS: u32 = ${QUERY_CONTINUATION_WORDS}u;
const QUERY_SPILL_WORDS: u32 = ${QUERY_SPILL_ENTRY_WORDS}u;
const QUERY_WAVE_ARGS_WORDS: u32 = ${QUERY_WAVE_ARGS_WORDS}u;
`;

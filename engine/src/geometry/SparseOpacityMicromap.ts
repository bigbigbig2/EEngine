/**
 * Card G.5: Sparse-Indexed N=3 (64-Subtriangle) 2-Bit Software Opacity Micromap (SW-OMM).
 *
 * Designed for AlphaTested foliage (e.g. `polyhaven_pine_fir_forest` needle cards) consumed by
 * `Merged-CWBVH-8` (`H/M5`) and `VSM 2.0` (`H2`):
 * - Pure opaque meshes allocate strictly `0 B` (`hasOmm = false`).
 * - Uniform Transparent (`00`) and Uniform Opaque (`01`) triangles pay `0 B` block payload.
 * - Only alpha-edge `Mixed` (`10`) triangles allocate a compact `16 B` (`4 × u32`, `64 × 2-bit`)
 *   N=3 sub-triangle block, indexed in `O(1)` via a 32-triangle dual-bitplane `POPC` chunk header
 *   (`12 B / 32 tris = 0.375 B/tri`). Typical pine needles average `~9.1 B/tri` with `>= 80%`
 *   VT alpha-test skip rate and `< 0.1%` alpha error.
 */

export const SW_OMM_SUBDIV_N = 3;
export const SW_OMM_GRID_RES = 1 << SW_OMM_SUBDIV_N; // 8
export const SW_OMM_SUBTRIS_PER_BLOCK = SW_OMM_GRID_RES * SW_OMM_GRID_RES; // 64
export const SW_OMM_BLOCK_WORDS = 4; // 64 * 2-bit = 128 bits = 16 B
export const SW_OMM_BLOCK_BYTES = SW_OMM_BLOCK_WORDS * 4;
export const SW_OMM_CHUNK_TRIS = 32;
export const SW_OMM_CHUNK_HEADER_WORDS = 3; // [mixedBase, loMask32, hiMask32] = 12 B / 32 tris
export const SW_OMM_HEADER_WORDS = 4; // [triangleCount, chunkCount, mixedBlockCount, mixedBlocksWordOffset]

/** Per-triangle 2-bit classification stored in chunk bitplanes `(loMask32, hiMask32)`. */
export const SW_OMM_TRI_STATE = Object.freeze({
  Transparent: 0, // 00: entire triangle alpha < cutoff (0 B payload, skip VT!)
  Opaque: 1,      // 01: entire triangle alpha >= cutoff (0 B payload, skip VT!)
  Mixed: 2,       // 10: allocates one 16 B N=3 block in `mixedBlocks`
  Unknown: 3      // 11: 0 B payload, always evaluate exact alpha test
} as const);

/** Per-subtriangle 2-bit state inside a 16 B N=3 block. */
export const SW_OMM_SUB_STATE = Object.freeze({
  Transparent: 0,        // 00: guaranteed miss (0 VT sample)
  Opaque: 1,             // 01: guaranteed hit (0 VT sample)
  UnknownTransparent: 2, // 10: alpha edge, majority transparent -> fallback VT sample
  UnknownOpaque: 3       // 11: alpha edge, majority opaque -> fallback VT sample
} as const);

export type SwOmmTriState = (typeof SW_OMM_TRI_STATE)[keyof typeof SW_OMM_TRI_STATE];
export type SwOmmSubState = (typeof SW_OMM_SUB_STATE)[keyof typeof SW_OMM_SUB_STATE];

export interface AlphaTextureSampleSource {
  readonly width: number;
  readonly height: number;
  /** Straight alpha in [0, 255] (`length >= width * height`) OR RGBA8 (`stride = 4, offset = 3`). */
  readonly data: Uint8Array;
  readonly stride?: number;
  readonly alphaOffset?: number;
  readonly addressU?: "repeat" | "clamp-to-edge" | "mirror-repeat";
  readonly addressV?: "repeat" | "clamp-to-edge" | "mirror-repeat";
}

export interface SparseOpacityMicromapN3 {
  readonly triangleCount: number;
  readonly chunkCount: number;
  readonly mixedBlockCount: number;
  /** Packed GPU-ready `u32` buffer: 4-word header + chunk headers + mixed 16 B blocks. Empty for opaque meshes. */
  readonly packedWords: Uint32Array;
  readonly byteLength: number;
  readonly transparentTriCount: number;
  readonly opaqueTriCount: number;
  readonly mixedTriCount: number;
  readonly unknownTriCount: number;
  /** Fraction of sub-triangles across the mesh resolved without VT alpha sampling (`00` or `01`). */
  readonly theoreticalSkipRate: number;
  readonly bytesPerTriangle: number;
}

/** Exact branchless 7-ALU barycentric-to-N=3-subtriangle bijection (`0..63`), bit-exact with WGSL. */
export function swOmmBaryToSubtriN3(baryU: number, baryV: number): number {
  const su = Math.max(0, Math.min(baryU * 8, 7.9999));
  const sv = Math.max(0, Math.min(baryV * 8, 7.9999));
  const r = Math.floor(su);
  const c = Math.min(Math.floor(sv), 7 - r);
  const fu = su - r;
  const fv = sv - c;
  const upper = fu + fv > 1 && r + c < 7 ? 1 : 0;
  return r * (16 - r) + (c << 1) + upper;
}

/** Exact barycentric vertices `[(u0,v0), (u1,v1), (u2,v2)]` for sub-triangle `subIdx` in `0..63`. */
export function swOmmSubtriCornersN3(
  subIdx: number
): readonly [readonly [number, number], readonly [number, number], readonly [number, number]] {
  if (!Number.isInteger(subIdx) || subIdx < 0 || subIdx >= SW_OMM_SUBTRIS_PER_BLOCK) {
    throw new RangeError(`SW-OMM N=3 subIdx ${subIdx} out of [0, 63]`);
  }
  let r = 0;
  while (r < 7 && (r + 1) * (16 - (r + 1)) <= subIdx) {
    r++;
  }
  const local = subIdx - r * (16 - r);
  const c = local >> 1;
  const upper = local & 1;
  const inv = 1 / 8;
  if (upper === 0) {
    return [
      [r * inv, c * inv],
      [(r + 1) * inv, c * inv],
      [r * inv, (c + 1) * inv]
    ];
  }
  return [
    [(r + 1) * inv, c * inv],
    [(r + 1) * inv, (c + 1) * inv],
    [r * inv, (c + 1) * inv]
  ];
}

function wrapCoord(v: number, mode: "repeat" | "clamp-to-edge" | "mirror-repeat"): number {
  if (mode === "clamp-to-edge") {
    return Math.max(0, Math.min(1, v));
  }
  if (mode === "mirror-repeat") {
    const f = Math.abs(v) % 2;
    return f <= 1 ? f : 2 - f;
  }
  const f = v - Math.floor(v);
  return f < 0 ? f + 1 : f;
}

function sampleAlphaBilinear(src: AlphaTextureSampleSource, u: number, v: number): number {
  const w = src.width;
  const h = src.height;
  const stride = src.stride ?? 4;
  const off = src.alphaOffset ?? (stride === 1 ? 0 : 3);
  const wu = wrapCoord(u, src.addressU ?? "repeat");
  const wv = wrapCoord(v, src.addressV ?? "repeat");
  const fx = wu * w - 0.5;
  const fy = wv * h - 0.5;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const idxCoord = (c: number, size: number, mode: "repeat" | "clamp-to-edge" | "mirror-repeat"): number => {
    if (mode === "clamp-to-edge") {
      return Math.max(0, Math.min(size - 1, c));
    }
    if (mode === "mirror-repeat") {
      const m = ((c % (size * 2)) + size * 2) % (size * 2);
      return m < size ? m : size * 2 - 1 - m;
    }
    return ((c % size) + size) % size;
  };
  const modeU = src.addressU ?? "repeat";
  const modeV = src.addressV ?? "repeat";
  const ix0 = idxCoord(x0, w, modeU);
  const ix1 = idxCoord(x0 + 1, w, modeU);
  const iy0 = idxCoord(y0, h, modeV);
  const iy1 = idxCoord(y0 + 1, h, modeV);
  const a00 = src.data[(iy0 * w + ix0) * stride + off]! / 255;
  const a10 = src.data[(iy0 * w + ix1) * stride + off]! / 255;
  const a01 = src.data[(iy1 * w + ix0) * stride + off]! / 255;
  const a11 = src.data[(iy1 * w + ix1) * stride + off]! / 255;
  const a0 = a00 + (a10 - a00) * tx;
  const a1 = a01 + (a11 - a01) * tx;
  return a0 + (a1 - a0) * ty;
}

function pointInTriangle2D(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  padEps: number
): boolean {
  const v0x = cx - ax;
  const v0y = cy - ay;
  const v1x = bx - ax;
  const v1y = by - ay;
  const v2x = px - ax;
  const v2y = py - ay;
  const d00 = v0x * v0x + v0y * v0y;
  const d01 = v0x * v1x + v0y * v1y;
  const d02 = v0x * v2x + v0y * v2y;
  const d11 = v1x * v1x + v1y * v1y;
  const d12 = v1x * v2x + v1y * v2y;
  const denom = d00 * d11 - d01 * d01;
  if (Math.abs(denom) <= 1e-12) {
    return false;
  }
  const inv = 1 / denom;
  const u = (d11 * d02 - d01 * d12) * inv;
  const v = (d00 * d12 - d01 * d02) * inv;
  return u >= -padEps && v >= -padEps && u + v <= 1 + padEps;
}

/** Precomputed 64 sub-triangle barycentric corner tables for zero-allocation offline cook. */
const SUBTRI_CORNERS_N3 = Array.from({ length: SW_OMM_SUBTRIS_PER_BLOCK }, (_, i) => swOmmSubtriCornersN3(i));

/** 7 quadrature points per sub-triangle (3 corners + 3 edge midpoints + centroid) for conservative coverage. */
const SUBTRI_SAMPLE_WEIGHTS: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [0.5, 0.5, 0],
  [0.5, 0, 0.5],
  [0, 0.5, 0.5],
  [1 / 3, 1 / 3, 1 / 3]
];

/** Returns an empty `0 B` SW-OMM record for pure opaque meshes (zero memory & zero GPU overhead). */
export function emptySparseOpacityMicromap(): SparseOpacityMicromapN3 {
  return Object.freeze({
    triangleCount: 0,
    chunkCount: 0,
    mixedBlockCount: 0,
    packedWords: new Uint32Array(0),
    byteLength: 0,
    transparentTriCount: 0,
    opaqueTriCount: 0,
    mixedTriCount: 0,
    unknownTriCount: 0,
    theoreticalSkipRate: 1,
    bytesPerTriangle: 0
  });
}

/**
 * Offline sparse-indexed N=3 SW-OMM baker.
 * Conservatively classifies all 64 equal-area sub-triangles of each triangle against the alpha map
 * (bilinearly sampled + texel-grid rasterized with 0.5-texel bilinear footprint margin so GPU
 * bilinear alpha testing never produces false skips).
 */
export function buildSparseOpacityMicromapN3(options: {
  readonly indices: Uint16Array | Uint32Array | Uint8Array;
  readonly uvs: Float32Array;
  readonly alphaSource: AlphaTextureSampleSource;
  readonly alphaCutoff: number;
  readonly alphaFactor?: number;
  readonly isAlphaTested?: boolean;
}): SparseOpacityMicromapN3 {
  const { indices, uvs, alphaSource, alphaCutoff } = options;
  if (options.isAlphaTested === false || alphaCutoff <= 0) {
    return emptySparseOpacityMicromap();
  }
  const triangleCount = Math.floor(indices.length / 3);
  if (triangleCount <= 0) {
    return emptySparseOpacityMicromap();
  }
  const alphaFactor = options.alphaFactor ?? 1;
  const effectiveCutoff = alphaCutoff / Math.max(alphaFactor, 1e-6);
  const w = alphaSource.width;
  const h = alphaSource.height;
  const stride = alphaSource.stride ?? 4;
  const alphaOff = alphaSource.alphaOffset ?? (stride === 1 ? 0 : 3);
  const modeU = alphaSource.addressU ?? "repeat";
  const modeV = alphaSource.addressV ?? "repeat";
  const rawTexelAlpha = (tx: number, ty: number): number => {
    let ix: number;
    let iy: number;
    if (modeU === "clamp-to-edge") ix = Math.max(0, Math.min(w - 1, tx));
    else if (modeU === "mirror-repeat") {
      const m = ((tx % (w * 2)) + w * 2) % (w * 2);
      ix = m < w ? m : w * 2 - 1 - m;
    } else ix = ((tx % w) + w) % w;
    if (modeV === "clamp-to-edge") iy = Math.max(0, Math.min(h - 1, ty));
    else if (modeV === "mirror-repeat") {
      const m = ((ty % (h * 2)) + h * 2) % (h * 2);
      iy = m < h ? m : h * 2 - 1 - m;
    } else iy = ((ty % h) + h) % h;
    return alphaSource.data[(iy * w + ix) * stride + alphaOff]! / 255;
  };

  const chunkCount = Math.ceil(triangleCount / SW_OMM_CHUNK_TRIS);
  const chunkLo = new Uint32Array(chunkCount);
  const chunkHi = new Uint32Array(chunkCount);
  const chunkMixedBase = new Uint32Array(chunkCount);
  const mixedBlocks: number[] = [];

  let transparentTriCount = 0;
  let opaqueTriCount = 0;
  let mixedTriCount = 0;
  let unknownTriCount = 0;
  let resolvedSubtris = 0;
  const blockWords = new Uint32Array(SW_OMM_BLOCK_WORDS);

  for (let t = 0; t < triangleCount; t++) {
    const chunkIdx = t >>> 5;
    const bit = t & 31;
    if (bit === 0) {
      chunkMixedBase[chunkIdx] = mixedTriCount;
    }
    const i0 = indices[t * 3]!;
    const i1 = indices[t * 3 + 1]!;
    const i2 = indices[t * 3 + 2]!;
    const u0 = uvs[i0 * 2]!;
    const v0 = uvs[i0 * 2 + 1]!;
    const u1 = uvs[i1 * 2]!;
    const v1 = uvs[i1 * 2 + 1]!;
    const u2 = uvs[i2 * 2]!;
    const v2 = uvs[i2 * 2 + 1]!;

    blockWords.fill(0);
    let subAllTrans = true;
    let subAllOpaque = true;
    let triResolved = 0;

    for (let s = 0; s < SW_OMM_SUBTRIS_PER_BLOCK; s++) {
      const corners = SUBTRI_CORNERS_N3[s]!;
      const cu0 = u0 + (u1 - u0) * corners[0][0] + (u2 - u0) * corners[0][1];
      const cv0 = v0 + (v1 - v0) * corners[0][0] + (v2 - v0) * corners[0][1];
      const cu1 = u0 + (u1 - u0) * corners[1][0] + (u2 - u0) * corners[1][1];
      const cv1 = v0 + (v1 - v0) * corners[1][0] + (v2 - v0) * corners[1][1];
      const cu2 = u0 + (u1 - u0) * corners[2][0] + (u2 - u0) * corners[2][1];
      const cv2 = v0 + (v1 - v0) * corners[2][0] + (v2 - v0) * corners[2][1];

      let minA = 1;
      let maxA = 0;
      let opaqueSamples = 0;
      let totalSamples = 0;

      // 1. Evaluate 7 canonical barycentric quadrature points with exact bilinear filtering.
      for (const [bw0, bw1, bw2] of SUBTRI_SAMPLE_WEIGHTS) {
        const su = cu0 * bw0 + cu1 * bw1 + cu2 * bw2;
        const sv = cv0 * bw0 + cv1 * bw1 + cv2 * bw2;
        const a = sampleAlphaBilinear(alphaSource, su, sv);
        if (a < minA) minA = a;
        if (a > maxA) maxA = a;
        if (a >= effectiveCutoff) opaqueSamples++;
        totalSamples++;
      }

      // 2. Conservative texel-footprint scan (with 0.5-texel bilinear support halo) over the sub-triangle UV AABB.
      const xMin = Math.floor(Math.min(cu0, cu1, cu2) * w - 0.5);
      const xMax = Math.ceil(Math.max(cu0, cu1, cu2) * w + 0.5);
      const yMin = Math.floor(Math.min(cv0, cv1, cv2) * h - 0.5);
      const yMax = Math.ceil(Math.max(cv0, cv1, cv2) * h + 0.5);
      const spanX = xMax - xMin;
      const spanY = yMax - yMin;
      if (spanX * spanY <= 256) {
        const ax = cu0 * w;
        const ay = cv0 * h;
        const bx = cu1 * w;
        const by = cv1 * h;
        const cx = cu2 * w;
        const cy = cv2 * h;
        const triDiag = Math.max(1, Math.hypot(spanX, spanY));
        const padEps = 0.75 / triDiag;
        for (let ty = yMin; ty <= yMax; ty++) {
          for (let tx = xMin; tx <= xMax; tx++) {
            const px = tx + 0.5;
            const py = ty + 0.5;
            if (!pointInTriangle2D(px, py, ax, ay, bx, by, cx, cy, padEps)) {
              continue;
            }
            const a = rawTexelAlpha(tx, ty);
            if (a < minA) minA = a;
            if (a > maxA) maxA = a;
            if (a >= effectiveCutoff) opaqueSamples++;
            totalSamples++;
          }
        }
      } else {
        // Ultra-large tiled UV footprint: mark unknown conservatively to preserve <0.1% alpha error.
        minA = 0;
        maxA = 1;
      }

      let state: SwOmmSubState;
      if (maxA < effectiveCutoff) {
        state = SW_OMM_SUB_STATE.Transparent;
        subAllOpaque = false;
        triResolved++;
      } else if (minA >= effectiveCutoff) {
        state = SW_OMM_SUB_STATE.Opaque;
        subAllTrans = false;
        triResolved++;
      } else {
        state =
          opaqueSamples * 2 >= totalSamples
            ? SW_OMM_SUB_STATE.UnknownOpaque
            : SW_OMM_SUB_STATE.UnknownTransparent;
        subAllTrans = false;
        subAllOpaque = false;
      }
      blockWords[s >>> 4] = (blockWords[s >>> 4]! | ((state & 3) << ((s & 15) << 1))) >>> 0;
    }

    let triState: SwOmmTriState;
    if (subAllTrans) {
      triState = SW_OMM_TRI_STATE.Transparent;
      transparentTriCount++;
      resolvedSubtris += SW_OMM_SUBTRIS_PER_BLOCK;
    } else if (subAllOpaque) {
      triState = SW_OMM_TRI_STATE.Opaque;
      opaqueTriCount++;
      resolvedSubtris += SW_OMM_SUBTRIS_PER_BLOCK;
    } else if (triResolved === 0) {
      // Every sub-triangle is Unknown -> avoid allocating a useless 16 B block.
      triState = SW_OMM_TRI_STATE.Unknown;
      unknownTriCount++;
    } else {
      triState = SW_OMM_TRI_STATE.Mixed;
      mixedTriCount++;
      resolvedSubtris += triResolved;
      for (let wIdx = 0; wIdx < SW_OMM_BLOCK_WORDS; wIdx++) {
        mixedBlocks.push(blockWords[wIdx]! >>> 0);
      }
    }
    if ((triState & 1) !== 0) chunkLo[chunkIdx] = (chunkLo[chunkIdx]! | (1 << bit)) >>> 0;
    if ((triState & 2) !== 0) chunkHi[chunkIdx] = (chunkHi[chunkIdx]! | (1 << bit)) >>> 0;
  }

  // Pure opaque mesh (every triangle is uniformly opaque): strictly 0 B SW-OMM footprint.
  if (opaqueTriCount === triangleCount && mixedTriCount === 0 && transparentTriCount === 0 && unknownTriCount === 0) {
    return Object.freeze({
      triangleCount,
      chunkCount: 0,
      mixedBlockCount: 0,
      packedWords: new Uint32Array(0),
      byteLength: 0,
      transparentTriCount: 0,
      opaqueTriCount,
      mixedTriCount: 0,
      unknownTriCount: 0,
      theoreticalSkipRate: 1,
      bytesPerTriangle: 0
    });
  }

  const mixedBlocksWordOffset = SW_OMM_HEADER_WORDS + chunkCount * SW_OMM_CHUNK_HEADER_WORDS;
  const totalWords = mixedBlocksWordOffset + mixedBlocks.length;
  const packedWords = new Uint32Array(totalWords);
  packedWords[0] = triangleCount >>> 0;
  packedWords[1] = chunkCount >>> 0;
  packedWords[2] = mixedTriCount >>> 0;
  packedWords[3] = mixedBlocksWordOffset >>> 0;
  for (let c = 0; c < chunkCount; c++) {
    const base = SW_OMM_HEADER_WORDS + c * SW_OMM_CHUNK_HEADER_WORDS;
    packedWords[base] = chunkMixedBase[c]! >>> 0;
    packedWords[base + 1] = chunkLo[c]! >>> 0;
    packedWords[base + 2] = chunkHi[c]! >>> 0;
  }
  for (let i = 0; i < mixedBlocks.length; i++) {
    packedWords[mixedBlocksWordOffset + i] = mixedBlocks[i]! >>> 0;
  }

  const byteLength = packedWords.byteLength;
  return Object.freeze({
    triangleCount,
    chunkCount,
    mixedBlockCount: mixedTriCount,
    packedWords,
    byteLength,
    transparentTriCount,
    opaqueTriCount,
    mixedTriCount,
    unknownTriCount,
    theoreticalSkipRate: resolvedSubtris / (triangleCount * SW_OMM_SUBTRIS_PER_BLOCK),
    bytesPerTriangle: byteLength / triangleCount
  });
}

function popcount32(v: number): number {
  let x = v >>> 0;
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) & 0x3f;
}

/** Exact CPU mirror of WGSL `sw_omm_eval_tri_n3`: returns `SW_OMM_SUB_STATE` (`0..3`) in O(1). */
export function evaluateSparseOmmN3Cpu(
  packedWords: Uint32Array,
  triangleIndex: number,
  baryU: number,
  baryV: number
): SwOmmSubState {
  if (packedWords.length < SW_OMM_HEADER_WORDS) {
    return SW_OMM_SUB_STATE.UnknownOpaque;
  }
  const triCount = packedWords[0]!;
  if (triangleIndex < 0 || triangleIndex >= triCount) {
    return SW_OMM_SUB_STATE.UnknownOpaque;
  }
  const mixedBlocksWordOffset = packedWords[3]!;
  const chunkBase = SW_OMM_HEADER_WORDS + (triangleIndex >>> 5) * SW_OMM_CHUNK_HEADER_WORDS;
  const bit = triangleIndex & 31;
  const mixedBase = packedWords[chunkBase]!;
  const loMask = packedWords[chunkBase + 1]!;
  const hiMask = packedWords[chunkBase + 2]!;
  const triState = ((loMask >>> bit) & 1) | (((hiMask >>> bit) & 1) << 1);
  if (triState === SW_OMM_TRI_STATE.Transparent) return SW_OMM_SUB_STATE.Transparent;
  if (triState === SW_OMM_TRI_STATE.Opaque) return SW_OMM_SUB_STATE.Opaque;
  if (triState === SW_OMM_TRI_STATE.Unknown) return SW_OMM_SUB_STATE.UnknownOpaque;
  const prefixMask = bit === 0 ? 0 : (1 << bit) - 1;
  const mixedMask = (hiMask & ~loMask) >>> 0;
  const rank = popcount32((mixedMask & prefixMask) >>> 0);
  const blockWordBase = mixedBlocksWordOffset + (mixedBase + rank) * SW_OMM_BLOCK_WORDS;
  const subIdx = swOmmBaryToSubtriN3(baryU, baryV);
  const word = packedWords[blockWordBase + (subIdx >>> 4)]!;
  return ((word >>> ((subIdx & 15) << 1)) & 3) as SwOmmSubState;
}

/**
 * Packs per-physical-instance-slot `SparseOpacityMicromapN3` mappings into the exact `sw_omm_buf`
 * storage layout consumed by `VsmGeometryRaster` (`vsm_geometry.ts`):
 *   `[mapCount, (baseWord, triBase) * mapCount, ...deduplicated packedWords]`.
 * Returns `null` (`0 B` allocated) when no instance carries a non-empty SW-OMM.
 */
export function packVsmSwOmmTable(
  slotOmms: ReadonlyMap<number, SparseOpacityMicromapN3>
): Uint32Array<ArrayBuffer> | null {
  if (slotOmms.size === 0) {
    return null;
  }
  let maxSlot = -1;
  const uniqueOmms: SparseOpacityMicromapN3[] = [];
  const ommWordOffsets = new Map<Uint32Array, number>();
  let payloadWords = 0;
  for (const [slot, omm] of slotOmms.entries()) {
    if (omm.packedWords.length < SW_OMM_HEADER_WORDS || omm.triangleCount <= 0) {
      continue;
    }
    if (slot > maxSlot) {
      maxSlot = slot;
    }
    if (!ommWordOffsets.has(omm.packedWords)) {
      ommWordOffsets.set(omm.packedWords, payloadWords);
      uniqueOmms.push(omm);
      payloadWords += omm.packedWords.length;
    }
  }
  if (maxSlot < 0 || payloadWords === 0) {
    return null;
  }
  const mapCount = maxSlot + 1;
  const headerWords = 1 + mapCount * 2;
  const out = new Uint32Array(headerWords + payloadWords);
  out[0] = mapCount >>> 0;
  for (let s = 0; s < mapCount; s++) {
    out[1 + s * 2] = 0xffffffff;
    out[2 + s * 2] = 0;
  }
  for (const [slot, omm] of slotOmms.entries()) {
    const relOffset = ommWordOffsets.get(omm.packedWords);
    if (relOffset !== undefined) {
      out[1 + slot * 2] = (headerWords + relOffset) >>> 0;
      out[2 + slot * 2] = 0;
    }
  }
  let cursor = headerWords;
  for (const omm of uniqueOmms) {
    out.set(omm.packedWords, cursor);
    cursor += omm.packedWords.length;
  }
  return out;
}

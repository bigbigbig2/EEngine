/**
 * Portable 8-bit Provoking-Vertex Meshlet Remapping (Card G.4d).
 *
 * Faithful TypeScript port of `zeux/meshoptimizer` (MIT) `meshopt_generateProvokingIndexBuffer`
 * specialized for V5 clusters (`vertexCount <= 128`, `triangleCount <= 128`).
 *
 * Mathematical guarantee:
 * - Slots `0 .. triCount - 1` hold the provoking (first) vertex of triangle `t`, so
 *   `slot8 === localPrimitive` (`0..127`) is recovered bit-exact in fragment shaders via
 *   standard WebGPU Core `@interpolate(flat, first)` without `@builtin(primitive_index)`.
 * - Cyclic CCW rotation `(a,b,c) -> (b,c,a) -> (c,a,b)` preserves front/back winding and
 *   minimizes provoking vertex clones by preferring the lowest remaining valence vertex.
 * - Each unique vertex `v` not yet assigned a provoking slot gets at most one shared slot
 *   in `[triCount, totalSlots)`. Since at least `k >= 1` vertices serve as provoking vertices,
 *   `totalSlots = triCount + (vertexCount - k) <= 128 + 128 - 1 = 255 < 256`, proving every
 *   V5 cluster unconditionally fits inside an 8-bit slot `(hw_idx << 8u) | slot8`.
 */

export interface ProvokingMeshlet8Bit {
  /** Cyclically rotated original vertex indices (`3 * triangleCount` bytes, CCW preserved). */
  readonly rotatedTriangles: Uint8Array;
  /** Per-triangle cyclic rotation code (`0`: (a,b,c), `1`: (b,c,a), `2`: (c,a,b)) for SW-OMM barycentric un-rotation. */
  readonly rotations: Uint8Array;
  /** Packed secondary 8-bit slots per triangle: `s1 | (s2 << 8)` (`s0 === triangleIndex`). */
  readonly provokingSecondary: Uint16Array;
  /** Map from 8-bit provoking slot (`0 .. totalSlots - 1`) to original local vertex (`0 .. 127`). */
  readonly reorderTable: Uint8Array;
  readonly triangleCount: number;
  readonly vertexCount: number;
  readonly totalSlots: number;
  readonly clonedProvokingCount: number;
}

export function generateProvokingMeshlet8Bit(
  triangles: Uint8Array,
  triangleCount: number,
  vertexCount: number
): ProvokingMeshlet8Bit {
  if (
    !Number.isInteger(triangleCount) ||
    triangleCount < 1 ||
    triangleCount > 128 ||
    !Number.isInteger(vertexCount) ||
    vertexCount < 1 ||
    vertexCount > 128 ||
    triangles.length < triangleCount * 3
  ) {
    throw new RangeError(
      `ProvokingMeshlet8Bit requires 1..128 triangles and 1..128 vertices (got T=${triangleCount}, V=${vertexCount})`
    );
  }

  const valence = new Int32Array(vertexCount);
  for (let t = 0; t < triangleCount; t++) {
    const a = triangles[t * 3]!;
    const b = triangles[t * 3 + 1]!;
    const c = triangles[t * 3 + 2]!;
    if (a >= vertexCount || b >= vertexCount || c >= vertexCount) {
      throw new RangeError(`Meshlet triangle ${t} index out of [0, ${vertexCount}) bounds`);
    }
    valence[a]! += 1;
    valence[b]! += 1;
    valence[c]! += 1;
  }

  const usedAsProvoking = new Uint8Array(vertexCount);
  const sharedSlot = new Int16Array(vertexCount).fill(-1);
  const reorderScratch = new Uint8Array(256);
  const rotatedTriangles = new Uint8Array(triangleCount * 3);
  const rotations = new Uint8Array(triangleCount);
  const provokingSecondary = new Uint16Array(triangleCount);
  let clonedProvokingCount = 0;

  // Pass 1: assign slot `t` as provoking vertex of triangle `t` via lowest-valence CCW rotation.
  for (let t = 0; t < triangleCount; t++) {
    const a = triangles[t * 3]!;
    const b = triangles[t * 3 + 1]!;
    const c = triangles[t * 3 + 2]!;

    let bestRot = -1;
    let bestVal = 0x7fffffff;
    if (!usedAsProvoking[a] && valence[a]! < bestVal) {
      bestVal = valence[a]!;
      bestRot = 0;
    }
    if (!usedAsProvoking[b] && valence[b]! < bestVal) {
      bestVal = valence[b]!;
      bestRot = 1;
    }
    if (!usedAsProvoking[c] && valence[c]! < bestVal) {
      bestVal = valence[c]!;
      bestRot = 2;
    }
    valence[a]! -= 1;
    valence[b]! -= 1;
    valence[c]! -= 1;

    let p0: number;
    let p1: number;
    let p2: number;
    if (bestRot === 0) {
      p0 = a;
      p1 = b;
      p2 = c;
      usedAsProvoking[p0] = 1;
    } else if (bestRot === 1) {
      p0 = b;
      p1 = c;
      p2 = a;
      usedAsProvoking[p0] = 1;
    } else if (bestRot === 2) {
      p0 = c;
      p1 = a;
      p2 = b;
      usedAsProvoking[p0] = 1;
    } else {
      // All 3 vertices already provoked earlier triangles: clone `a` into provoking slot `t`.
      p0 = a;
      p1 = b;
      p2 = c;
      clonedProvokingCount += 1;
    }

    rotatedTriangles[t * 3] = p0;
    rotatedTriangles[t * 3 + 1] = p1;
    rotatedTriangles[t * 3 + 2] = p2;
    rotations[t] = bestRot >= 0 ? bestRot : 0;
    reorderScratch[t] = p0;
    if (sharedSlot[p0]! < 0) {
      sharedSlot[p0] = t;
    }
  }

  // Pass 2: reuse existing provoking slots for shared non-provoking corners, allocating new slots only when absent.
  let nextSlot = triangleCount;
  for (let t = 0; t < triangleCount; t++) {
    const v1 = rotatedTriangles[t * 3 + 1]!;
    const v2 = rotatedTriangles[t * 3 + 2]!;
    let s1 = sharedSlot[v1]!;
    if (s1 < 0) {
      if (nextSlot >= 256) {
        throw new RangeError(`ProvokingMeshlet8Bit slot overflow (${nextSlot} >= 256)`);
      }
      s1 = nextSlot++;
      reorderScratch[s1] = v1;
      sharedSlot[v1] = s1;
    }
    let s2 = sharedSlot[v2]!;
    if (s2 < 0) {
      if (nextSlot >= 256) {
        throw new RangeError(`ProvokingMeshlet8Bit slot overflow (${nextSlot} >= 256)`);
      }
      s2 = nextSlot++;
      reorderScratch[s2] = v2;
      sharedSlot[v2] = s2;
    }
    provokingSecondary[t] = (s1 & 0xff) | ((s2 & 0xff) << 8);
  }

  return Object.freeze({
    rotatedTriangles,
    rotations,
    provokingSecondary,
    reorderTable: reorderScratch.slice(0, nextSlot),
    triangleCount,
    vertexCount,
    totalSlots: nextSlot,
    clonedProvokingCount
  });
}

/** Word count appended directly after `tri[0..triCount-1]` in `resident_bank`:
 *  `ceil(triCount / 2)` words for packed `(s1, s2)` pairs + `ceil(totalSlots / 4)` words for `reorderTable`. */
export function provokingMeshletExtraWords(triangleCount: number, totalSlots: number): number {
  return ((triangleCount + 1) >>> 1) + ((totalSlots + 3) >>> 2);
}

/** Byte length of the offline-baked V5 triangle+provoking blob starting at `meshlet.triangleByteOffset`. */
export function offlineProvokingBlobBytes(triangleCount: number, totalSlots: number): number {
  const rotTriBytes = ((triangleCount * 3 + 3) >>> 2) * 4;
  const headerBytes = 4;
  const secAndReorderBytes = provokingMeshletExtraWords(triangleCount, totalSlots) * 4;
  const rotCodeBytes = ((triangleCount + 15) >>> 4) * 4;
  return rotTriBytes + headerBytes + secAndReorderBytes + rotCodeBytes;
}

export interface OfflineProvokingMeshletSlice {
  readonly triangleCount: number;
  readonly vertexCount: number;
  readonly totalSlots: number;
  readonly clonedProvokingCount: number;
  readonly rotTriByteOffset: number;
  readonly tablesByteOffset: number;
  readonly tablesByteLength: number;
  readonly rotCodesByteOffset: number;
}

/**
 * Zero-allocation descriptor of an offline-baked V5 `kMeshletV5Provoking8Bit` meshlet slice
 * produced by `GeometryCooker.cpp`. Eliminates 100% of runtime CPU `generateProvokingMeshlet8Bit` work.
 */
export function inspectOfflineProvokingMeshlet8Bit(
  view: DataView,
  triangleByteOffset: number,
  triangleCount: number,
  vertexCount: number,
  limitByteOffset: number
): OfflineProvokingMeshletSlice | undefined {
  if (triangleCount < 1 || triangleCount > 128 || vertexCount < 1 || vertexCount > 128) {
    return undefined;
  }
  const rotTriBytes = ((triangleCount * 3 + 3) >>> 2) * 4;
  const headerOffset = triangleByteOffset + rotTriBytes;
  if (headerOffset + 4 > limitByteOffset) {
    return undefined;
  }
  const headerWord = view.getUint32(headerOffset, true);
  const totalSlots = headerWord & 0xffff;
  const clonedProvokingCount = headerWord >>> 16;
  if (totalSlots < triangleCount || totalSlots > 256) {
    return undefined;
  }
  const tablesByteOffset = headerOffset + 4;
  const tablesByteLength = provokingMeshletExtraWords(triangleCount, totalSlots) * 4;
  const rotCodesByteOffset = tablesByteOffset + tablesByteLength;
  const rotCodeBytes = ((triangleCount + 15) >>> 4) * 4;
  if (rotCodesByteOffset + rotCodeBytes > limitByteOffset) {
    return undefined;
  }
  return {
    triangleCount,
    vertexCount,
    totalSlots,
    clonedProvokingCount,
    rotTriByteOffset: triangleByteOffset,
    tablesByteOffset,
    tablesByteLength,
    rotCodesByteOffset
  };
}

/** Writes the provoking secondary table and reorder table directly into a little-endian DataView. */
export function writeProvokingMeshletTables(
  view: DataView,
  byteOffset: number,
  meshlet: ProvokingMeshlet8Bit
): number {
  const secWords = (meshlet.triangleCount + 1) >>> 1;
  let cursor = byteOffset;
  for (let w = 0; w < secWords; w++) {
    const t0 = w * 2;
    const t1 = t0 + 1;
    const lo = meshlet.provokingSecondary[t0]!;
    const hi = t1 < meshlet.triangleCount ? meshlet.provokingSecondary[t1]! : 0;
    view.setUint32(cursor, (lo | (hi << 16)) >>> 0, true);
    cursor += 4;
  }
  const reorderWords = (meshlet.totalSlots + 3) >>> 2;
  const rt = meshlet.reorderTable;
  for (let w = 0; w < reorderWords; w++) {
    const i = w * 4;
    const b0 = i < rt.length ? rt[i]! : 0;
    const b1 = i + 1 < rt.length ? rt[i + 1]! : 0;
    const b2 = i + 2 < rt.length ? rt[i + 2]! : 0;
    const b3 = i + 3 < rt.length ? rt[i + 3]! : 0;
    view.setUint32(cursor, (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0, true);
    cursor += 4;
  }
  return cursor - byteOffset;
}

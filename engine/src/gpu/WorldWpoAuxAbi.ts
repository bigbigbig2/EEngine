import {
  GEOMETRY_QUERY_CLUSTER_BYTES,
  GEOMETRY_QUERY_GROUP_BYTES,
  geometryQueryClusterGroup,
  geometryQueryIndex
} from "../assets/geometry-product/GeometryQueryProduct.js";
import { GPU_INSTANCE_FLAGS } from "./GpuInstanceAbi.js";
import type { GeometryQueryInstanceSnapshot } from "./GeometryQueryInstanceSnapshot.js";
import type { GeometryQueryGeometryLease } from "./VirtualGeometryResidency.js";
import type { GiSceneCwbvh8Index } from "../render/gi/GiSceneIndex.js";

/** Private exact-query WPO auxiliary layout. All offsets are u32 words;
 * records are keyed by the retained directory identity, NOT by physical
 * instance slots or CWBVH traversal ordering.
 *
 * Header [magic, rowCount, dataBegin, wordCount]; directory entries
 * [directoryBase,row,firstWord,triangleCount,firstTri]; each row's data starts with
 * ready/hasSourceColor bits, followed by six original source words per
 * unrotated primitive: oct normal x/y/z, RGBA8 color x/y/z.
 *
 * This deliberately contains no deformed positions or per-instance copies.
 * Shared asset duplicates use the same payload, and static-only assets
 * allocate no auxiliary triangles. A changed asset-membership set must
 * republish these immutable rows before the corresponding queries are valid.
 */
export const WORLD_WPO_AUX_MAGIC = 0x31504f57; // WOP1
export const WORLD_WPO_AUX_HEADER_WORDS = 4;
export const WORLD_WPO_AUX_ROW_WORDS = 5;
export const WORLD_WPO_AUX_TRI_WORDS = 6;
export const WORLD_WPO_AUX_READY = 1;
export const WORLD_WPO_AUX_HAS_COLOR = 2;

export interface WorldWpoAuxRow {
  readonly directoryBase: number;
  readonly row: number;
  readonly triangleCount: number;
  readonly firstWord: number;
  /** Actual CWBVH global triangle-cache range begin, stable across micro sorting. */
  readonly firstTri: number;
}

export interface WorldWpoAuxPlan {
  readonly rows: readonly WorldWpoAuxRow[];
  /** Header and row directory only; an ordered GPU source decode fills data. */
  readonly directoryWords: Uint32Array;
  readonly wordCount: number;
  readonly triangleCount: number;
  readonly membershipKey: string;
}

export type SourceMembership = Pick<GeometryQueryInstanceSnapshot, "geometryKeys" | "instanceFlags">;

function assetKey(product: number, generation: number, asset: number): string {
  return `${product}/${generation}/${asset}`;
}

/** Exact authored asset set, including multiple instances sharing a Product. */
export function worldWpoAssetMembership(source: SourceMembership): ReadonlySet<string> {
  if (source.geometryKeys.length !== 3 * source.instanceFlags.length) {
    throw new RangeError("WPO membership lacks complete source instance identities");
  }
  const assets = new Set<string>();
  for (let ordinal = 0; ordinal < source.instanceFlags.length; ordinal++) {
    const flags = source.instanceFlags[ordinal]!;
    const needed = GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.WindAnimated;
    if ((flags & needed) !== needed) continue;
    const base = 3 * ordinal;
    assets.add(assetKey(
      source.geometryKeys[base]!,
      source.geometryKeys[base + 1]!,
      source.geometryKeys[base + 2]!
    ));
  }
  return assets;
}

/** Reuse the exact retained index's directory copies. No CPU full scene
 * vertex walk and no per-instance triangle duplication. */
export function worldWpoAuxPlan(
  source: SourceMembership,
  index: Pick<GiSceneCwbvh8Index, "copies">,
  leases: readonly GeometryQueryGeometryLease[],
  maxBindingBytes: number
): WorldWpoAuxPlan {
  const assets = worldWpoAssetMembership(source);
  const membershipKey = [...assets].sort().join("|");
  if (!Number.isSafeInteger(maxBindingBytes) || maxBindingBytes < 16) {
    throw new RangeError("Invalid WPO auxiliary binding budget");
  }
  const rawRows: Omit<WorldWpoAuxRow, "firstWord">[] = [];
  let segmentIndex = 0;
  for (const lease of leases) {
    const section = geometryQueryIndex(lease.cut.descriptor);
    let begin = 0;
    for (const segment of lease.segments) {
      const copy = index.copies[segmentIndex++];
      if (!copy || copy.buffer !== segment.metadata || (copy.offset & 3) !== 0 ||
          begin + copy.rows > lease.cut.clusters.length) {
        throw new Error("WPO source directory identity disagrees with the retained query index");
      }
      let firstTri = copy.firstPrimitive;
      for (let row = 0; row < copy.rows; row++) {
        const cluster = lease.cut.clusters[begin + row]!;
        const group = section.groups + geometryQueryClusterGroup(section, cluster) * GEOMETRY_QUERY_GROUP_BYTES;
        const local = section.view.getUint32(group + 4, true);
        const key = assetKey(lease.productTableSlot, lease.productGeneration, lease.assetReferenceBegin + local);
        const count = section.view.getUint32(section.clusters + cluster * GEOMETRY_QUERY_CLUSTER_BYTES + 4, true) & 65535;
        if (assets.has(key)) {
          if (count <= 0 || count > 128) throw new RangeError("WPO exact leaf primitive count is invalid");
          rawRows.push({ directoryBase: copy.offset / 4, row, triangleCount: count, firstTri });
        }
        firstTri += count;
      }
      begin += copy.rows;
    }
    if (begin !== lease.cut.clusters.length) {
      throw new Error("WPO publication omitted a retained directory row");
    }
  }
  if (segmentIndex !== index.copies.length) throw new Error("WPO publication omitted an index segment");
  return worldWpoAuxLayout(rawRows, membershipKey, maxBindingBytes);
}

/** Independent size/directory contract used by the source-backed planner.
 * Keys must be sorted and unique for the exact GPU binary search. */
export function worldWpoAuxLayout(
  rawRows: readonly Omit<WorldWpoAuxRow, "firstWord">[],
  membershipKey: string,
  maxBindingBytes: number
): WorldWpoAuxPlan {
  let triangleCount = 0;
  for (const [i, row] of rawRows.entries()) {
    const previous = rawRows[i - 1];
    if (![row.directoryBase, row.row, row.triangleCount, row.firstTri].every(Number.isSafeInteger) ||
      row.directoryBase < 0 || row.directoryBase > 0xffffffff ||
      row.row < 0 || row.row > 0xffffffff || row.triangleCount < 1 || row.triangleCount > 128 ||
      row.firstTri < 0 || row.firstTri + row.triangleCount > 0xffffffff ||
      (previous !== undefined && (previous.directoryBase > row.directoryBase ||
        (previous.directoryBase === row.directoryBase && previous.row >= row.row) ||
        previous.firstTri + previous.triangleCount > row.firstTri))) {
      throw new RangeError("Invalid or ambiguous WPO auxiliary leaf key");
    }
    triangleCount += row.triangleCount;
  }
  const dataBegin = WORLD_WPO_AUX_HEADER_WORDS + rawRows.length * WORLD_WPO_AUX_ROW_WORDS;
  let wordCount = dataBegin;
  const rows = rawRows.map(row => {
    const firstWord = wordCount;
    wordCount += 1 + row.triangleCount * WORLD_WPO_AUX_TRI_WORDS;
    return { ...row, firstWord };
  });
  if (!Number.isSafeInteger(maxBindingBytes) || maxBindingBytes < 16 ||
      !Number.isSafeInteger(wordCount) || wordCount > 0xffffffff || wordCount * 4 > maxBindingBytes) {
    throw new RangeError("Exact WPO auxiliary publication exceeds its admitted binding budget");
  }
  const directoryWords = new Uint32Array(dataBegin);
  directoryWords.set([WORLD_WPO_AUX_MAGIC, rows.length, dataBegin, wordCount]);
  rows.forEach((row, i) => {
    directoryWords.set([row.directoryBase, row.row, row.firstWord, row.triangleCount, row.firstTri],
      WORLD_WPO_AUX_HEADER_WORDS + WORLD_WPO_AUX_ROW_WORDS * i);
  });
  return { rows, directoryWords, wordCount, triangleCount, membershipKey };
}

/** CPU mathematical bound for the local coordinate projection of an arbitrary
 * world-space WPO vector with Euclidean length <= maxDisplacement. The
 * inverse is the actual packed column-major affine: row i = [i,i+4,i+8].
 * No positive-scale/uniform-transform assumption (mirrors/shears allowed).
 * The GPU must additionally round outward at the decoded node interval. */
export function worldWpoLocalPadding(
  inverse: ArrayLike<number>,
  maxDisplacement: number
): readonly [number, number, number] {
  if (inverse.length !== 12 || !Number.isFinite(maxDisplacement) || maxDisplacement < 0) {
    throw new RangeError("Invalid WPO inverse/displacement bound");
  }
  for (let i = 0; i < 12; i++) if (!Number.isFinite(inverse[i])) throw new RangeError("Invalid WPO inverse");
  return [0, 1, 2].map(i => maxDisplacement * Math.hypot(inverse[i]!, inverse[i + 4]!, inverse[i + 8]!)) as [number, number, number];
}

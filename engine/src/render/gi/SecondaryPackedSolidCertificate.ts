import {geometryQueryIndex,geometryQueryClusterGroup,GEOMETRY_QUERY_GROUP_BYTES,GEOMETRY_QUERY_CLUSTER_BYTES} from "../../assets/geometry-product/GeometryQueryProduct.js";
import type {GeometryQueryGeometryLease} from "../../gpu/VirtualGeometryResidency.js";
import type {GiSceneCwbvh8Index} from "./GiSceneIndex.js";

export interface PackedSolidRange {readonly first:number;readonly count:number}
export interface PackedSolidClusterRange {readonly cluster:number;readonly count:number}
export interface PackedSolidSource {readonly product:number;readonly generation:number;readonly reference:number}
export interface PackedSolidComponentInfo {
  readonly componentId: number;
  readonly triangleCount: number;
  readonly convex: boolean;
}
export interface PackedSolidShellAnalysis {
  readonly valid: boolean;
  readonly componentCount: number;
  readonly allConvex: boolean;
  readonly components: readonly PackedSolidComponentInfo[];
  readonly triangleComponentIds: Uint32Array;
}
export interface PackedSolidCertificate {
  readonly ranges: readonly PackedSolidRange[];
  readonly clusters?: readonly PackedSolidClusterRange[];
  readonly triangles: number;
  readonly componentCount?: number;
  readonly allConvex?: boolean;
  readonly components?: readonly PackedSolidComponentInfo[];
  /** 1-based componentId indexed by source primitive index (0..triangles-1), present when componentCount > 1. */
  readonly sourcePrimComponentIds?: Uint8Array;
  /** Exact V5 cooked local triangle coordinates (triangles * 9 floats) for lease-level 3D nesting proof. */
  readonly localTriangles?: Float32Array;
  /** 1-based componentId indexed by localTriangles index (0..triangles-1), present when componentCount > 1. */
  readonly triangleComponentIds?: Uint8Array;
}

export type PackedSolidRangeOutcome =
  | Readonly<{ status: "ready"; certificate: PackedSolidCertificate }>
  | Readonly<{ status: "pending"; reason: string }>
  | Readonly<{ status: "invalid-topology"; reason: string }>
  | Readonly<{ status: "uncertified-complex"; reason: string }>;

export type PackedSolidCertificateStatus =
  | Readonly<{ status: "certified"; certificate: PackedSolidCertificate }>
  | Readonly<{ status: "pending"; reason: string }>
  | Readonly<{ status: "invalid-topology"; reason: string }>
  | Readonly<{ status: "uncertified-complex"; reason: string }>;

/** CPU and GPU certified solid topology bound (O(T) once per geometry lease;
 * pairwise 3D nesting is pre-certified on CPU once per lease so GPU lanes do O(1) lookup). */
export const MAX_CERTIFICATE_TRIANGLES = 4096;
export const MAX_GPU_INTERIOR_SCAN_TRIANGLES = 4096;

export function packedSolidRangesDetailed(
  leases: readonly GeometryQueryGeometryLease[],
  query: GiSceneCwbvh8Index,
  source: PackedSolidSource
): PackedSolidRangeOutcome {
  let global = 0;
  let globalCluster = 0;
  let copyIndex = 0;
  let expected = 0;
  let found = false;
  const ranges: PackedSolidRange[] = [];
  const rawClusters: { readonly dirWord: number; readonly segRow: number; readonly fallback: number; readonly count: number }[] = [];
  const targetDirWords = new Set<number>();
  for (const lease of leases) {
    const ix = geometryQueryIndex(lease.cut.descriptor);
    const selected =
      lease.productTableSlot === source.product && lease.productGeneration === source.generation;
    const local = source.reference - lease.assetReferenceBegin;
    const target = selected && local >= 0 && local < ix.assetCount;
    if (target) {
      if (found) {
        return Object.freeze({ status: "invalid-topology", reason: "duplicate geometry lease for source" });
      }
      found = true;
      const records = lease.cut.descriptor.assetRecords;
      expected = new DataView(records.buffer, records.byteOffset, records.byteLength).getUint32(
        local * 128 + 104,
        true
      );
      if (expected < 4) {
        return Object.freeze({
          status: "invalid-topology",
          reason: "fewer than 4 triangles cannot enclose a 3D closed manifold"
        });
      }
      if (expected > MAX_CERTIFICATE_TRIANGLES) {
        return Object.freeze({
          status: "uncertified-complex",
          reason: `solid triangle count ${expected} exceeds topology certificate bound ${MAX_CERTIFICATE_TRIANGLES}`
        });
      }
      if (lease.cut.missingGroups?.length) {
        return Object.freeze({ status: "pending", reason: "missing virtual geometry cluster groups" });
      }
      const demand = lease.cut.assets[local];
      if (!demand?.active || demand.domain !== null || demand.maximumError !== 0) {
        return Object.freeze({ status: "pending", reason: "non-leaf or inactive LOD cut for solid asset" });
      }
    }
    let row = 0;
    for (const segment of lease.segments) {
      const copy = query.copies[copyIndex++];
      if (!copy || copy.buffer !== segment.metadata || copy.firstPrimitive !== global || row + copy.rows > lease.cut.clusters.length) {
        return Object.freeze({ status: "pending", reason: "query segment copy mismatch" });
      }
      const dirWord = copy.offset >>> 2;
      for (let j = 0; j < copy.rows; j++) {
        const cluster = lease.cut.clusters[row++]!;
        const at = ix.clusters + cluster * GEOMETRY_QUERY_CLUSTER_BYTES;
        const group = ix.groups + geometryQueryClusterGroup(ix, cluster) * GEOMETRY_QUERY_GROUP_BYTES;
        const owner = ix.view.getUint32(group + 4, true);
        const count = ix.view.getUint32(at + 4, true) & 65535;
        if (target && owner === local) {
          if (ix.view.getUint32(at, true) !== 0xffffffff || count === 0) {
            return Object.freeze({ status: "pending", reason: "coarse non-leaf cluster resident" });
          }
          const last = ranges[ranges.length - 1];
          if (last && last.first + last.count === global) {
            ranges[ranges.length - 1] = { first: last.first, count: last.count + count };
          } else {
            ranges.push({ first: global, count });
          }
          targetDirWords.add(dirWord);
          rawClusters.push({ dirWord, segRow: j, fallback: globalCluster, count });
        }
        global += count;
        globalCluster += 1;
      }
    }
    if (row !== lease.cut.clusters.length) {
      return Object.freeze({ status: "pending", reason: "incomplete cluster cut copy" });
    }
  }
  if (!found || copyIndex !== query.copies.length || global !== query.primitives) {
    return Object.freeze({ status: "pending", reason: "solid asset not yet present in current query index" });
  }
  if (ranges.reduce((sum, r) => sum + r.count, 0) !== expected) {
    return Object.freeze({ status: "invalid-topology", reason: "resident leaf triangle sum mismatch" });
  }
  const clusters: PackedSolidClusterRange[] = [];
  const leafCount = query.cwbvh8LeafCount ?? 0;
  const leafWords = query.leafWords;
  if (leafWords && leafCount > 0 && leafWords.length >= leafCount * 4 && leafWords[0] !== 0xffffffff) {
    const outerLeafByDirRow = new Map<string, number>();
    for (let li = 0; li < leafCount; li++) {
      const lwDir = leafWords[li * 4]!;
      if (targetDirWords.has(lwDir)) {
        const lwRow = leafWords[li * 4 + 1]!;
        outerLeafByDirRow.set(`${lwDir}:${lwRow}`, li);
      }
    }
    for (const rc of rawClusters) {
      const outerLeaf = outerLeafByDirRow.get(`${rc.dirWord}:${rc.segRow}`);
      if (outerLeaf === undefined) {
        return Object.freeze({ status: "pending", reason: "solid cluster missing from CWBVH-8 outer leaf table" });
      }
      clusters.push({ cluster: outerLeaf, count: rc.count });
    }
  } else {
    for (const rc of rawClusters) {
      clusters.push({ cluster: rc.fallback, count: rc.count });
    }
  }
  return Object.freeze({
    status: "ready",
    certificate: Object.freeze({
      ranges: Object.freeze(ranges.map((r) => Object.freeze(r))),
      clusters: Object.freeze(clusters.map((c) => Object.freeze(c))),
      triangles: expected
    })
  });
}

export function packedSolidRanges(
  leases: readonly GeometryQueryGeometryLease[],
  query: GiSceneCwbvh8Index,
  source: PackedSolidSource
): PackedSolidCertificate | null {
  const outcome = packedSolidRangesDetailed(leases, query, source);
  return outcome.status === "ready" ? outcome.certificate : null;
}

// Every finite f32 is an integer multiple of 2^-149. Exact BigInt predicates
// avoid conflating a tiny slit or reversed incidence with numeric epsilon.
function lattice(bits:number):bigint|null{
 const exp=(bits>>>23)&255,frac=bits&0x7fffff;if(exp===255)return null;
 const mag=exp===0?BigInt(frac):BigInt(0x800000|frac)<<BigInt(exp-1);
 return (bits>>>31)!==0?-mag:mag;
}
type V=readonly [bigint,bigint,bigint];
const sub=(a:V,b:V):V=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const cross=(a:V,b:V):V=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const dot=(a:V,b:V)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];

/** Exact BigInt topological decomposition of a packed 36B triangle soup into
 * connected closed oriented 2-manifold shells with positive signed volume and
 * exact per-component convexity classification. Every certified component gets
 * a 1-based componentId (never 0) so disjoint shells in one instance keep
 * distinct physical volume identities while multi-material faces on the same
 * connected shell share one volume identity. */
export function analyzePackedSolidShells(words: Uint32Array): PackedSolidShellAnalysis {
  const invalid = (): PackedSolidShellAnalysis =>
    Object.freeze({
      valid: false,
      componentCount: 0,
      allConvex: false,
      components: Object.freeze([]),
      triangleComponentIds: new Uint32Array(0)
    });

  if (words.length % 9 !== 0 || words.length < 36 || words.length / 9 > MAX_CERTIFICATE_TRIANGLES) {
    return invalid();
  }
  const totalRawTris = words.length / 9;
  const vertices: V[] = [];
  const byKey = new Map<string, number>();
  const triangles: number[][] = [];
  const faceSourceTri: number[] = [];
  const faceNormals: V[] = [];
  const collapsedRawTris: { rawIndex: number; vertices: readonly number[] }[] = [];
  for (let at = 0; at < words.length; at += 9) {
    const rawIndex = at / 9;
    const tri: number[] = [];
    for (let v = 0; v < 3; v++) {
      const p = [lattice(words[at + v * 3]!), lattice(words[at + v * 3 + 1]!), lattice(words[at + v * 3 + 2]!)];
      if (p.some((x) => x === null)) {
        return invalid();
      }
      const q = p as unknown as V;
      const key = q.join("/");
      let id = byKey.get(key);
      if (id === undefined) {
        id = vertices.length;
        byKey.set(key, id);
        vertices.push(q);
      }
      tri.push(id);
    }
    if (new Set(tri).size < 3) {
      // Collapsed 2-vertex UV-pole cap simplex [p, p, q] has zero 1-chain
      // boundary d[p, p, q] = (p->q) + (q->p) = 0 and zero volume; its
      // vertices must still belong to a certified closed manifold shell below.
      collapsedRawTris.push({ rawIndex, vertices: tri });
      continue;
    }
    const a = vertices[tri[0]!]!;
    const b = vertices[tri[1]!]!;
    const c = vertices[tri[2]!]!;
    const normal = cross(sub(b, a), sub(c, a));
    if (normal.every((x) => x === 0n)) {
      return invalid();
    }
    triangles.push(tri);
    faceSourceTri.push(rawIndex);
    faceNormals.push(normal);
  }
  if (triangles.length < 4) {
    return invalid();
  }

  const edges = new Map<string, { a: number; b: number; face: number }[]>();
  const links = vertices.map(() => new Map<number, Set<number>>());
  const neighbors = triangles.map(() => [] as number[]);
  for (let face = 0; face < triangles.length; face++) {
    const t = triangles[face]!;
    for (let i = 0; i < 3; i++) {
      const a = t[i]!;
      const b = t[(i + 1) % 3]!;
      const c = t[(i + 2) % 3]!;
      const key = Math.min(a, b) + "/" + Math.max(a, b);
      let uses = edges.get(key);
      if (!uses) {
        uses = [];
        edges.set(key, uses);
      }
      uses.push({ a, b, face });
      if (uses.length > 2) {
        return invalid();
      }
      const link = links[a]!;
      let bn = link.get(b);
      if (!bn) {
        bn = new Set();
        link.set(b, bn);
      }
      if (bn.has(c)) {
        return invalid();
      }
      bn.add(c);
      let cn = link.get(c);
      if (!cn) {
        cn = new Set();
        link.set(c, cn);
      }
      cn.add(b);
    }
  }

  for (const uses of edges.values()) {
    if (uses.length !== 2 || uses[0]!.a !== uses[1]!.b || uses[0]!.b !== uses[1]!.a) {
      return invalid();
    }
    neighbors[uses[0]!.face]!.push(uses[1]!.face);
    neighbors[uses[1]!.face]!.push(uses[0]!.face);
  }

  const floodSize = (first: number, next: (n: number) => Iterable<number>): number => {
    const seen = new Set([first]);
    const todo = [first];
    while (todo.length > 0) {
      for (const n of next(todo.pop()!)) {
        if (!seen.has(n)) {
          seen.add(n);
          todo.push(n);
        }
      }
    }
    return seen.size;
  };

  // Edge manifold alone misses two cones welded at a single vertex.
  for (const link of links) {
    if (link.size < 3 || [...link.values()].some((x) => x.size !== 2)) {
      return invalid();
    }
    const first = link.keys().next().value;
    if (first === undefined || floodSize(first, (n) => link.get(n)!) !== link.size) {
      return invalid();
    }
  }

  const faceComponentIds = new Uint32Array(triangles.length);
  const rawTriangleComponentIds = new Uint32Array(totalRawTris);
  const vertexComponentIds = new Uint32Array(vertices.length);
  const components: PackedSolidComponentInfo[] = [];
  let allConvex = true;

  for (let startFace = 0; startFace < triangles.length; startFace++) {
    if (faceComponentIds[startFace] !== 0) {
      continue;
    }
    const componentId = components.length + 1;
    if (componentId > 255) {
      return invalid();
    }
    const compFaces: number[] = [];
    const compVertices = new Set<number>();
    const stack = [startFace];
    faceComponentIds[startFace] = componentId;
    while (stack.length > 0) {
      const face = stack.pop()!;
      compFaces.push(face);
      rawTriangleComponentIds[faceSourceTri[face]!] = componentId;
      const tri = triangles[face]!;
      compVertices.add(tri[0]!);
      compVertices.add(tri[1]!);
      compVertices.add(tri[2]!);
      vertexComponentIds[tri[0]!] = componentId;
      vertexComponentIds[tri[1]!] = componentId;
      vertexComponentIds[tri[2]!] = componentId;
      for (const adj of neighbors[face]!) {
        if (faceComponentIds[adj] === 0) {
          faceComponentIds[adj] = componentId;
          stack.push(adj);
        }
      }
    }

    if (compFaces.length < 4) {
      return invalid();
    }
    let volume6 = 0n;
    for (let i = 0; i < compFaces.length; i++) {
      const t = triangles[compFaces[i]!]!;
      volume6 += dot(vertices[t[0]!]!, cross(vertices[t[1]!]!, vertices[t[2]!]!));
    }
    if (volume6 <= 0n) {
      return invalid();
    }

    let convex = true;
    const compVertexList = [...compVertices];
    for (let i = 0; i < compFaces.length && convex; i++) {
      const face = compFaces[i]!;
      const anchor = vertices[triangles[face]![0]!]!;
      const n = faceNormals[face]!;
      for (let j = 0; j < compVertexList.length; j++) {
        const v = vertices[compVertexList[j]!]!;
        if (dot(n, sub(v, anchor)) > 0n) {
          convex = false;
          break;
        }
      }
    }
    if (!convex) {
      allConvex = false;
    }
    if (!convex && hasNonAdjacentSelfIntersection(words, triangles, faceSourceTri, compFaces)) {
      return invalid();
    }
    components.push(
      Object.freeze({
        componentId,
        triangleCount: compFaces.length,
        convex
      })
    );
  }

  for (const collapsed of collapsedRawTris) {
    const c0 = vertexComponentIds[collapsed.vertices[0]!]!;
    const c1 = vertexComponentIds[collapsed.vertices[1]!]!;
    const c2 = vertexComponentIds[collapsed.vertices[2]!]!;
    if (c0 === 0 || c0 !== c1 || c0 !== c2) {
      return invalid();
    }
    rawTriangleComponentIds[collapsed.rawIndex] = c0;
    const entry = components[c0 - 1]!;
    components[c0 - 1] = Object.freeze({
      componentId: entry.componentId,
      triangleCount: entry.triangleCount + 1,
      convex: entry.convex
    });
  }

  return Object.freeze({
    valid: components.length > 0,
    componentCount: components.length,
    allConvex: components.length > 0 && allConvex,
    components: Object.freeze(components),
    triangleComponentIds: rawTriangleComponentIds
  });
}

/** Verifies the actual packed 36B triangle soup's combinatorial closed,
 * connected oriented 2-manifold and positive signed volume. */
export function certifyPackedSolidShell(words: Uint32Array): boolean {
  const analysis = analyzePackedSolidShells(words);
  return analysis.valid && analysis.componentCount === 1;
}

type Vec3 = readonly [number, number, number];

function readLocalTriFloats(words: Uint32Array): Float32Array {
  return new Float32Array(words.buffer, words.byteOffset, words.length);
}

function segmentIntersectsTriangleInteriorOrFace(
  p0x: number, p0y: number, p0z: number,
  p1x: number, p1y: number, p1z: number,
  v0x: number, v0y: number, v0z: number,
  v1x: number, v1y: number, v1z: number,
  v2x: number, v2y: number, v2z: number,
  strictEndpoints: boolean
): boolean {
  const dx = p1x - p0x;
  const dy = p1y - p0y;
  const dz = p1z - p0z;
  const e1x = v1x - v0x;
  const e1y = v1y - v0y;
  const e1z = v1z - v0z;
  const e2x = v2x - v0x;
  const e2y = v2y - v0y;
  const e2z = v2z - v0z;
  const px = dy * e2z - dz * e2y;
  const py = dz * e2x - dx * e2z;
  const pz = dx * e2y - dy * e2x;
  const det = e1x * px + e1y * py + e1z * pz;
  if (Math.abs(det) <= 1e-30) {
    return false;
  }
  const invDet = 1.0 / det;
  const tx = p0x - v0x;
  const ty = p0y - v0y;
  const tz = p0z - v0z;
  const eps = strictEndpoints ? 1e-6 : -1e-6;
  const u = (tx * px + ty * py + tz * pz) * invDet;
  if (u < eps || u > 1.0 - eps) {
    return false;
  }
  const qx = ty * e1z - tz * e1y;
  const qy = tz * e1x - tx * e1z;
  const qz = tx * e1y - ty * e1x;
  const v = (dx * qx + dy * qy + dz * qz) * invDet;
  if (v < eps || u + v > 1.0 - eps) {
    return false;
  }
  const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
  return strictEndpoints ? t > 1e-6 && t < 1.0 - 1e-6 : t >= -1e-6 && t <= 1.0 + 1e-6;
}

function hasNonAdjacentSelfIntersection(
  words: Uint32Array,
  triangles: readonly (readonly number[])[],
  faceSourceTri: readonly number[],
  compFaces: readonly number[]
): boolean {
  const n = compFaces.length;
  if (n <= 4) {
    return false;
  }
  const floats = readLocalTriFloats(words);
  const bounds = new Float64Array(n * 6);
  const order = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    order[i] = i;
    const face = compFaces[i]!;
    const b = faceSourceTri[face]! * 9;
    const x0 = floats[b]!, y0 = floats[b + 1]!, z0 = floats[b + 2]!;
    const x1 = floats[b + 3]!, y1 = floats[b + 4]!, z1 = floats[b + 5]!;
    const x2 = floats[b + 6]!, y2 = floats[b + 7]!, z2 = floats[b + 8]!;
    const o = i * 6;
    bounds[o] = Math.min(x0, x1, x2);
    bounds[o + 1] = Math.min(y0, y1, y2);
    bounds[o + 2] = Math.min(z0, z1, z2);
    bounds[o + 3] = Math.max(x0, x1, x2);
    bounds[o + 4] = Math.max(y0, y1, y2);
    bounds[o + 5] = Math.max(z0, z1, z2);
  }
  order.sort((a, b) => bounds[a * 6]! - bounds[b * 6]!);
  for (let ii = 0; ii < n; ii++) {
    const ia = order[ii]!;
    const oa = ia * 6;
    const maxXa = bounds[oa + 3]!;
    const minYa = bounds[oa + 1]!, maxYa = bounds[oa + 4]!;
    const minZa = bounds[oa + 2]!, maxZa = bounds[oa + 5]!;
    const fa = compFaces[ia]!;
    const ta = triangles[fa]!;
    const ba = faceSourceTri[fa]! * 9;
    for (let jj = ii + 1; jj < n; jj++) {
      const ib = order[jj]!;
      const ob = ib * 6;
      if (bounds[ob]! > maxXa) {
        break;
      }
      if (
        bounds[ob + 4]! < minYa ||
        bounds[ob + 1]! > maxYa ||
        bounds[ob + 5]! < minZa ||
        bounds[ob + 2]! > maxZa
      ) {
        continue;
      }
      const fb = compFaces[ib]!;
      const tb = triangles[fb]!;
      let sharedCount = 0;
      let sharedA = -1;
      let sharedB = -1;
      for (let va = 0; va < 3; va++) {
        for (let vb = 0; vb < 3; vb++) {
          if (ta[va] === tb[vb]) {
            sharedCount++;
            sharedA = va;
            sharedB = vb;
          }
        }
      }
      if (sharedCount >= 2) {
        continue;
      }
      const bb = faceSourceTri[fb]! * 9;
      if (sharedCount === 1) {
        const aOpp0 = ((sharedA + 1) % 3) * 3;
        const aOpp1 = ((sharedA + 2) % 3) * 3;
        const bOpp0 = ((sharedB + 1) % 3) * 3;
        const bOpp1 = ((sharedB + 2) % 3) * 3;
        if (
          segmentIntersectsTriangleInteriorOrFace(
            floats[ba + aOpp0]!, floats[ba + aOpp0 + 1]!, floats[ba + aOpp0 + 2]!,
            floats[ba + aOpp1]!, floats[ba + aOpp1 + 1]!, floats[ba + aOpp1 + 2]!,
            floats[bb]!, floats[bb + 1]!, floats[bb + 2]!,
            floats[bb + 3]!, floats[bb + 4]!, floats[bb + 5]!,
            floats[bb + 6]!, floats[bb + 7]!, floats[bb + 8]!,
            true
          ) ||
          segmentIntersectsTriangleInteriorOrFace(
            floats[bb + bOpp0]!, floats[bb + bOpp0 + 1]!, floats[bb + bOpp0 + 2]!,
            floats[bb + bOpp1]!, floats[bb + bOpp1 + 1]!, floats[bb + bOpp1 + 2]!,
            floats[ba]!, floats[ba + 1]!, floats[ba + 2]!,
            floats[ba + 3]!, floats[ba + 4]!, floats[ba + 5]!,
            floats[ba + 6]!, floats[ba + 7]!, floats[ba + 8]!,
            true
          )
        ) {
          return true;
        }
        continue;
      }
      for (let e = 0; e < 3; e++) {
        const e0 = e * 3;
        const e1 = ((e + 1) % 3) * 3;
        if (
          segmentIntersectsTriangleInteriorOrFace(
            floats[ba + e0]!, floats[ba + e0 + 1]!, floats[ba + e0 + 2]!,
            floats[ba + e1]!, floats[ba + e1 + 1]!, floats[ba + e1 + 2]!,
            floats[bb]!, floats[bb + 1]!, floats[bb + 2]!,
            floats[bb + 3]!, floats[bb + 4]!, floats[bb + 5]!,
            floats[bb + 6]!, floats[bb + 7]!, floats[bb + 8]!,
            false
          ) ||
          segmentIntersectsTriangleInteriorOrFace(
            floats[bb + e0]!, floats[bb + e0 + 1]!, floats[bb + e0 + 2]!,
            floats[bb + e1]!, floats[bb + e1 + 1]!, floats[bb + e1 + 2]!,
            floats[ba]!, floats[ba + 1]!, floats[ba + 2]!,
            floats[ba + 3]!, floats[ba + 4]!, floats[ba + 5]!,
            floats[ba + 6]!, floats[ba + 7]!, floats[ba + 8]!,
            false
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export interface CertifiedSolidNestInput {
  readonly volumeBaseId: number;
  readonly componentCount: number;
  readonly allConvex: boolean;
  readonly components?: readonly PackedSolidComponentInfo[];
  readonly localTriangles?: Float32Array;
  readonly triangleComponentIds?: Uint8Array;
  readonly affine?: readonly number[];
  readonly mirror?: boolean;
  readonly worldBox?: Readonly<{ min: Vec3; max: Vec3 }>;
}

interface WorldComponentGeometry {
  readonly volumeId: number;
  readonly convex: boolean;
  readonly mirror: boolean;
  readonly worldTris: Float32Array;
  readonly triCount: number;
  readonly lo: Vec3;
  readonly hi: Vec3;
  readonly sampleVertex: Vec3;
}

function transformWorldVertex(affine: readonly number[], vx: number, vy: number, vz: number): [number, number, number] {
  const f = Math.fround;
  return [
    f(f(f(affine[0]! * vx) + f(affine[4]! * vy)) + f(f(affine[8]! * vz) + affine[3]!)),
    f(f(f(affine[1]! * vx) + f(affine[5]! * vy)) + f(f(affine[9]! * vz) + affine[7]!)),
    f(f(f(affine[2]! * vx) + f(affine[6]! * vy)) + f(f(affine[10]! * vz) + affine[11]!))
  ];
}

function closestPointOnTriangleCpu(
  px: number, py: number, pz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number
): [number, number, number] {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return [ax, ay, az];

  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return [bx, by, bz];

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const denom = d1 - d3;
    const v = denom > 0 ? d1 / denom : 0;
    return [ax + abx * v, ay + aby * v, az + abz * v];
  }

  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return [cx, cy, cz];

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const denom = d2 - d6;
    const w = denom > 0 ? d2 / denom : 0;
    return [ax + acx * w, ay + acy * w, az + acz * w];
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const denom = (d4 - d3) + (d5 - d6);
    const w = denom > 0 ? (d4 - d3) / denom : 0;
    return [bx + (cx - bx) * w, by + (cy - by) * w, bz + (cz - bz) * w];
  }

  const sum = va + vb + vc;
  if (!(sum > 0)) return [ax, ay, az];
  const inv = 1 / sum;
  const v = vb * inv;
  const w = vc * inv;
  return [ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w];
}

function segmentSegmentDist2Cpu(
  p1x: number, p1y: number, p1z: number,
  q1x: number, q1y: number, q1z: number,
  p2x: number, p2y: number, p2z: number,
  q2x: number, q2y: number, q2z: number
): number {
  const d1x = q1x - p1x, d1y = q1y - p1y, d1z = q1z - p1z;
  const d2x = q2x - p2x, d2y = q2y - p2y, d2z = q2z - p2z;
  const rx = p1x - p2x, ry = p1y - p2y, rz = p1z - p2z;
  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;
  const tiny = 1e-30;
  let s = 0;
  let t = 0;
  if (a <= tiny && e <= tiny) {
    return rx * rx + ry * ry + rz * rz;
  }
  if (a <= tiny) {
    t = Math.min(1, Math.max(0, f / e));
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= tiny) {
      s = Math.min(1, Math.max(0, -c / a));
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;
      s = denom > tiny ? Math.min(1, Math.max(0, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.min(1, Math.max(0, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.min(1, Math.max(0, (b - c) / a));
      }
    }
  }
  const dx = p1x + d1x * s - (p2x + d2x * t);
  const dy = p1y + d1y * s - (p2y + d2y * t);
  const dz = p1z + d1z * s - (p2z + d2z * t);
  return dx * dx + dy * dy + dz * dz;
}

function trianglesStrictlyDisjointCpu(
  tA: Float32Array, oA: number,
  tB: Float32Array, oB: number,
  minSep: number
): boolean {
  const a0x = tA[oA]!, a0y = tA[oA + 1]!, a0z = tA[oA + 2]!;
  const a1x = tA[oA + 3]!, a1y = tA[oA + 4]!, a1z = tA[oA + 5]!;
  const a2x = tA[oA + 6]!, a2y = tA[oA + 7]!, a2z = tA[oA + 8]!;
  const b0x = tB[oB]!, b0y = tB[oB + 1]!, b0z = tB[oB + 2]!;
  const b1x = tB[oB + 3]!, b1y = tB[oB + 4]!, b1z = tB[oB + 5]!;
  const b2x = tB[oB + 6]!, b2y = tB[oB + 7]!, b2z = tB[oB + 8]!;
  if (
    segmentIntersectsTriangleInteriorOrFace(a0x, a0y, a0z, a1x, a1y, a1z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z, false) ||
    segmentIntersectsTriangleInteriorOrFace(a1x, a1y, a1z, a2x, a2y, a2z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z, false) ||
    segmentIntersectsTriangleInteriorOrFace(a2x, a2y, a2z, a0x, a0y, a0z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z, false) ||
    segmentIntersectsTriangleInteriorOrFace(b0x, b0y, b0z, b1x, b1y, b1z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z, false) ||
    segmentIntersectsTriangleInteriorOrFace(b1x, b1y, b1z, b2x, b2y, b2z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z, false) ||
    segmentIntersectsTriangleInteriorOrFace(b2x, b2y, b2z, b0x, b0y, b0z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z, false)
  ) {
    return false;
  }
  const sep2 = minSep * minSep;
  const vertsA = [
    [a0x, a0y, a0z],
    [a1x, a1y, a1z],
    [a2x, a2y, a2z]
  ] as const;
  const vertsB = [
    [b0x, b0y, b0z],
    [b1x, b1y, b1z],
    [b2x, b2y, b2z]
  ] as const;
  for (let i = 0; i < 3; i++) {
    const va = vertsA[i]!;
    const ca = closestPointOnTriangleCpu(va[0], va[1], va[2], b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z);
    const dxa = va[0] - ca[0], dya = va[1] - ca[1], dza = va[2] - ca[2];
    if (dxa * dxa + dya * dya + dza * dza <= sep2) return false;
    const vb = vertsB[i]!;
    const cb = closestPointOnTriangleCpu(vb[0], vb[1], vb[2], a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z);
    const dxb = vb[0] - cb[0], dyb = vb[1] - cb[1], dzb = vb[2] - cb[2];
    if (dxb * dxb + dyb * dyb + dzb * dzb <= sep2) return false;
  }
  for (let i = 0; i < 3; i++) {
    const aStart = vertsA[i]!, aEnd = vertsA[(i + 1) % 3]!;
    for (let j = 0; j < 3; j++) {
      const bStart = vertsB[j]!, bEnd = vertsB[(j + 1) % 3]!;
      if (
        segmentSegmentDist2Cpu(
          aStart[0], aStart[1], aStart[2],
          aEnd[0], aEnd[1], aEnd[2],
          bStart[0], bStart[1], bStart[2],
          bEnd[0], bEnd[1], bEnd[2]
        ) <= sep2
      ) {
        return false;
      }
    }
  }
  return true;
}

function absCrossCpu(ax: number, ay: number, az: number, bx: number, by: number, bz: number): [number, number, number] {
  return [ay * bz + az * by, az * bx + ax * bz, ax * by + ay * bx];
}

function solidPointBehindCpu(
  tris: Float32Array,
  o: number,
  px: number, py: number, pz: number,
  mirror: boolean
): boolean {
  const ax = tris[o]!, ay = tris[o + 1]!, az = tris[o + 2]!;
  const bx = tris[o + 3]!, by = tris[o + 4]!, bz = tris[o + 5]!;
  const cx = tris[o + 6]!, cy = tris[o + 7]!, cz = tris[o + 8]!;
  const ex = bx - ax, ey = by - ay, ez = bz - az;
  const fx = cx - ax, fy = cy - ay, fz = cz - az;
  const qx = px - ax, qy = py - ay, qz = pz - az;
  const sign = mirror ? -1 : 1;
  const nx = sign * (ey * fz - ez * fy);
  const ny = sign * (ez * fx - ex * fz);
  const nz = sign * (ex * fy - ey * fx);
  const gamma = 0.00000095367431640625;
  const tiny = 1e-36;
  const aex = Math.abs(ex), aey = Math.abs(ey), aez = Math.abs(ez);
  const afx = Math.abs(fx), afy = Math.abs(fy), afz = Math.abs(fz);
  const aqx = Math.abs(qx), aqy = Math.abs(qy), aqz = Math.abs(qz);
  const dex = aex * gamma + tiny, dey = aey * gamma + tiny, dez = aez * gamma + tiny;
  const dfx = afx * gamma + tiny, dfy = afy * gamma + tiny, dfz = afz * gamma + tiny;
  const dqx = aqx * gamma + tiny, dqy = aqy * gamma + tiny, dqz = aqz * gamma + tiny;
  const c1 = absCrossCpu(aex, aey, aez, dfx, dfy, dfz);
  const c2 = absCrossCpu(dex, dey, dez, afx, afy, afz);
  const c3 = absCrossCpu(dex, dey, dez, dfx, dfy, dfz);
  const c4 = absCrossCpu(aex, aey, aez, afx, afy, afz);
  const dnx = c1[0] + c2[0] + c3[0] + gamma * c4[0] + tiny;
  const dny = c1[1] + c2[1] + c3[1] + gamma * c4[1] + tiny;
  const dnz = c1[2] + c2[2] + c3[2] + gamma * c4[2] + tiny;
  const anx = Math.abs(nx), any = Math.abs(ny), anz = Math.abs(nz);
  const bound =
    anx * dqx + any * dqy + anz * dqz +
    dnx * (aqx + dqx) + dny * (aqy + dqy) + dnz * (aqz + dqz) +
    gamma * (anx * aqx + any * aqy + anz * aqz) +
    tiny;
  const signed = nx * qx + ny * qy + nz * qz;
  return anx < 1e20 && any < 1e20 && anz < 1e20 && bound >= 0 && signed < -bound;
}

function evaluateSolidComponentPointCpu(px: number, py: number, pz: number, comp: WorldComponentGeometry): 0 | 1 | 2 {
  const gamma = 0.00000095367431640625;
  const tiny = 1e-30;
  const tris = comp.worldTris;
  let solidAngleSum = 0;
  for (let t = 0; t < comp.triCount; t++) {
    const o = t * 9;
    const ax = tris[o]!, ay = tris[o + 1]!, az = tris[o + 2]!;
    const bx = tris[o + 3]!, by = tris[o + 4]!, bz = tris[o + 5]!;
    const cx = tris[o + 6]!, cy = tris[o + 7]!, cz = tris[o + 8]!;
    const triLoX = Math.min(ax, bx, cx), triLoY = Math.min(ay, by, cy), triLoZ = Math.min(az, bz, cz);
    const triHiX = Math.max(ax, bx, cx), triHiY = Math.max(ay, by, cy), triHiZ = Math.max(az, bz, cz);
    const errX = Math.max(Math.abs(px), Math.abs(triLoX), Math.abs(triHiX)) * (6 * gamma) + tiny;
    const errY = Math.max(Math.abs(py), Math.abs(triLoY), Math.abs(triHiY)) * (6 * gamma) + tiny;
    const errZ = Math.max(Math.abs(pz), Math.abs(triLoZ), Math.abs(triHiZ)) * (6 * gamma) + tiny;
    if (
      px >= triLoX - errX && px <= triHiX + errX &&
      py >= triLoY - errY && py <= triHiY + errY &&
      pz >= triLoZ - errZ && pz <= triHiZ + errZ
    ) {
      const c = closestPointOnTriangleCpu(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz);
      if (Math.abs(px - c[0]) <= errX && Math.abs(py - c[1]) <= errY && Math.abs(pz - c[2]) <= errZ) {
        return 2;
      }
    }
    const pax = ax - px, pay = ay - py, paz = az - pz;
    const pbx = bx - px, pby = by - py, pbz = bz - pz;
    const pcx = cx - px, pcy = cy - py, pcz = cz - pz;
    const la = Math.hypot(pax, pay, paz);
    const lb = Math.hypot(pbx, pby, pbz);
    const lc = Math.hypot(pcx, pcy, pcz);
    if (!(la > tiny && lb > tiny && lc > tiny)) {
      return 2;
    }
    const uax = pax / la, uay = pay / la, uaz = paz / la;
    const ubx = pbx / lb, uby = pby / lb, ubz = pbz / lb;
    const ucx = pcx / lc, ucy = pcy / lc, ucz = pcz / lc;
    const cbx = uby * ucz - ubz * ucy;
    const cby = ubz * ucx - ubx * ucz;
    const cbz = ubx * ucy - uby * ucx;
    const det = uax * cbx + uay * cby + uaz * cbz;
    const num = comp.mirror ? -det : det;
    const den =
      1 +
      (uax * ubx + uay * uby + uaz * ubz) +
      (ubx * ucx + uby * ucy + ubz * ucz) +
      (ucx * uax + ucy * uay + ucz * uaz);
    if (Math.abs(num) <= tiny && den <= 0) {
      return 2;
    }
    solidAngleSum += 2 * Math.atan2(num, den);
  }
  const winding = solidAngleSum * 0.07957747154594767;
  if (Math.abs(winding - 1) <= 0.025) return 1;
  if (Math.abs(winding) <= 0.025) return 0;
  return 2;
}

function proveComponentStrictNestingCpu(outer: WorldComponentGeometry, inner: WorldComponentGeometry): boolean {
  if (
    !(outer.lo[0] < inner.lo[0] && outer.lo[1] < inner.lo[1] && outer.lo[2] < inner.lo[2]) ||
    !(inner.hi[0] < outer.hi[0] && inner.hi[1] < outer.hi[1] && inner.hi[2] < outer.hi[2])
  ) {
    return false;
  }
  if (outer.convex) {
    for (let ti = 0; ti < inner.triCount; ti++) {
      const oi = ti * 9;
      for (let v = 0; v < 3; v++) {
        const vx = inner.worldTris[oi + v * 3]!;
        const vy = inner.worldTris[oi + v * 3 + 1]!;
        const vz = inner.worldTris[oi + v * 3 + 2]!;
        for (let to = 0; to < outer.triCount; to++) {
          if (!solidPointBehindCpu(outer.worldTris, to * 9, vx, vy, vz, outer.mirror)) {
            return false;
          }
        }
      }
    }
    return true;
  }

  if (evaluateSolidComponentPointCpu(inner.sampleVertex[0], inner.sampleVertex[1], inner.sampleVertex[2], outer) !== 1) {
    return false;
  }

  const gamma = 0.00000095367431640625;
  const pairScale = Math.max(
    Math.abs(outer.lo[0]), Math.abs(outer.lo[1]), Math.abs(outer.lo[2]),
    Math.abs(outer.hi[0]), Math.abs(outer.hi[1]), Math.abs(outer.hi[2])
  );
  const minSep = pairScale * (8 * gamma) + 1e-30;
  const innerPadLoX = inner.lo[0] - minSep, innerPadLoY = inner.lo[1] - minSep, innerPadLoZ = inner.lo[2] - minSep;
  const innerPadHiX = inner.hi[0] + minSep, innerPadHiY = inner.hi[1] + minSep, innerPadHiZ = inner.hi[2] + minSep;

  // Filter outer triangles to only those overlapping inner's padded AABB.
  const candidateOuterIndices: number[] = [];
  const candidateOuterBounds: number[] = [];
  const oTris = outer.worldTris;
  for (let to = 0; to < outer.triCount; to++) {
    const b = to * 9;
    const minX = Math.min(oTris[b]!, oTris[b + 3]!, oTris[b + 6]!);
    const maxX = Math.max(oTris[b]!, oTris[b + 3]!, oTris[b + 6]!);
    if (maxX < innerPadLoX || minX > innerPadHiX) continue;
    const minY = Math.min(oTris[b + 1]!, oTris[b + 4]!, oTris[b + 7]!);
    const maxY = Math.max(oTris[b + 1]!, oTris[b + 4]!, oTris[b + 7]!);
    if (maxY < innerPadLoY || minY > innerPadHiY) continue;
    const minZ = Math.min(oTris[b + 2]!, oTris[b + 5]!, oTris[b + 8]!);
    const maxZ = Math.max(oTris[b + 2]!, oTris[b + 5]!, oTris[b + 8]!);
    if (maxZ < innerPadLoZ || minZ > innerPadHiZ) continue;
    candidateOuterIndices.push(to);
    candidateOuterBounds.push(minX, minY, minZ, maxX, maxY, maxZ);
  }
  if (candidateOuterIndices.length === 0) {
    return true;
  }

  const iTris = inner.worldTris;
  const candCount = candidateOuterIndices.length;
  for (let ti = 0; ti < inner.triCount; ti++) {
    const bi = ti * 9;
    const aLoX = Math.min(iTris[bi]!, iTris[bi + 3]!, iTris[bi + 6]!) - minSep;
    const aHiX = Math.max(iTris[bi]!, iTris[bi + 3]!, iTris[bi + 6]!) + minSep;
    const aLoY = Math.min(iTris[bi + 1]!, iTris[bi + 4]!, iTris[bi + 7]!) - minSep;
    const aHiY = Math.max(iTris[bi + 1]!, iTris[bi + 4]!, iTris[bi + 7]!) + minSep;
    const aLoZ = Math.min(iTris[bi + 2]!, iTris[bi + 5]!, iTris[bi + 8]!) - minSep;
    const aHiZ = Math.max(iTris[bi + 2]!, iTris[bi + 5]!, iTris[bi + 8]!) + minSep;
    for (let c = 0; c < candCount; c++) {
      const cb = c * 6;
      if (
        aHiX < candidateOuterBounds[cb]! || candidateOuterBounds[cb + 3]! < aLoX ||
        aHiY < candidateOuterBounds[cb + 1]! || candidateOuterBounds[cb + 4]! < aLoY ||
        aHiZ < candidateOuterBounds[cb + 2]! || candidateOuterBounds[cb + 5]! < aLoZ
      ) {
        continue;
      }
      if (!trianglesStrictlyDisjointCpu(iTris, bi, oTris, candidateOuterIndices[c]! * 9, minSep)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Pre-certifies all strictly nested 3D volume pairs `[outerVolumeId, innerVolumeId]`
 * once per lease publication so GPU lanes perform O(1) lookup without O(T_1 * T_2)
 * per-lane inner loops. Fast-exits in 0 B / 0 work when fewer than 2 solid AABBs overlap.
 */
export function computeCertifiedNestedVolumePairs(
  entries: readonly CertifiedSolidNestInput[]
): readonly (readonly [number, number])[] {
  const totalComponents = entries.reduce((sum, e) => sum + e.componentCount, 0);
  if (totalComponents < 2) {
    return Object.freeze([]);
  }
  let anyOverlap = false;
  if (entries.some((e) => e.componentCount > 1)) {
    anyOverlap = true;
  } else {
    for (let i = 0; i < entries.length && !anyOverlap; i++) {
      const ba = entries[i]!.worldBox;
      if (!ba) {
        anyOverlap = true;
        break;
      }
      for (let j = i + 1; j < entries.length; j++) {
        const bb = entries[j]!.worldBox;
        if (
          !bb ||
          (ba.min[0] <= bb.max[0] && ba.max[0] >= bb.min[0] &&
           ba.min[1] <= bb.max[1] && ba.max[1] >= bb.min[1] &&
           ba.min[2] <= bb.max[2] && ba.max[2] >= bb.min[2])
        ) {
          anyOverlap = true;
          break;
        }
      }
    }
  }
  if (!anyOverlap) {
    return Object.freeze([]);
  }

  const worldComponents: WorldComponentGeometry[] = [];
  for (const entry of entries) {
    if (!entry.localTriangles || !entry.affine || entry.affine.length < 12) {
      continue;
    }
    const local = entry.localTriangles;
    const totalTris = Math.floor(local.length / 9);
    const mirror = entry.mirror === true;
    for (let comp = 1; comp <= entry.componentCount; comp++) {
      let compTriCount = 0;
      if (entry.componentCount === 1) {
        compTriCount = totalTris;
      } else if (entry.triangleComponentIds) {
        for (let t = 0; t < totalTris; t++) {
          if (entry.triangleComponentIds[t] === comp) compTriCount++;
        }
      }
      if (compTriCount < 4) continue;
      const worldTris = new Float32Array(compTriCount * 9);
      let loX = Infinity, loY = Infinity, loZ = Infinity;
      let hiX = -Infinity, hiY = -Infinity, hiZ = -Infinity;
      let sampleVertex: Vec3 = [0, 0, 0];
      let outIdx = 0;
      for (let t = 0; t < totalTris; t++) {
        if (entry.componentCount > 1 && entry.triangleComponentIds?.[t] !== comp) {
          continue;
        }
        const lb = t * 9;
        for (let v = 0; v < 3; v++) {
          const w = transformWorldVertex(
            entry.affine,
            local[lb + v * 3]!,
            local[lb + v * 3 + 1]!,
            local[lb + v * 3 + 2]!
          );
          if (outIdx === 0 && v === 0) {
            sampleVertex = w;
          }
          if (w[0] < loX) loX = w[0];
          if (w[1] < loY) loY = w[1];
          if (w[2] < loZ) loZ = w[2];
          if (w[0] > hiX) hiX = w[0];
          if (w[1] > hiY) hiY = w[1];
          if (w[2] > hiZ) hiZ = w[2];
          worldTris[outIdx * 9 + v * 3] = w[0];
          worldTris[outIdx * 9 + v * 3 + 1] = w[1];
          worldTris[outIdx * 9 + v * 3 + 2] = w[2];
        }
        outIdx++;
      }
      const compConvex =
        entry.componentCount === 1
          ? entry.allConvex
          : entry.components?.[comp - 1]?.convex === true;
      worldComponents.push({
        volumeId: entry.volumeBaseId + (comp - 1),
        convex: compConvex,
        mirror,
        worldTris,
        triCount: compTriCount,
        lo: [loX, loY, loZ],
        hi: [hiX, hiY, hiZ],
        sampleVertex
      });
    }
  }

  const pairs: Array<readonly [number, number]> = [];
  for (let i = 0; i < worldComponents.length; i++) {
    const outer = worldComponents[i]!;
    for (let j = 0; j < worldComponents.length; j++) {
      if (i === j) continue;
      const inner = worldComponents[j]!;
      if (proveComponentStrictNestingCpu(outer, inner)) {
        pairs.push(Object.freeze([outer.volumeId, inner.volumeId] as const));
      }
    }
  }
  return Object.freeze(pairs);
}

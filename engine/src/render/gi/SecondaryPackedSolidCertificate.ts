import {geometryQueryIndex,geometryQueryClusterGroup,GEOMETRY_QUERY_GROUP_BYTES,GEOMETRY_QUERY_CLUSTER_BYTES} from "../../assets/geometry-product/GeometryQueryProduct.js";
import type {GeometryQueryGeometryLease} from "../../gpu/VirtualGeometryResidency.js";
import type {GiSceneCwbvh8Index} from "./GiSceneIndex.js";

export interface PackedSolidRange {readonly first:number;readonly count:number}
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
  readonly triangles: number;
  readonly componentCount?: number;
  readonly allConvex?: boolean;
  /** 1-based componentId indexed by source primitive index (0..triangles-1), present when componentCount > 1. */
  readonly sourcePrimComponentIds?: Uint8Array;
}
/** A small certificate admission bound, not a traversal or physics cap.
 * Larger or otherwise unqualified sources continue to report unknown. */
const MAX_CERTIFICATE_TRIANGLES=256;

export function packedSolidRanges(leases:readonly GeometryQueryGeometryLease[],query:GiSceneCwbvh8Index,source:PackedSolidSource):PackedSolidCertificate|null{
 let global=0,copyIndex=0,expected=0,found=false;const ranges:PackedSolidRange[]=[];
 for(const lease of leases){
  const ix=geometryQueryIndex(lease.cut.descriptor);
  const selected=lease.productTableSlot===source.product&&lease.productGeneration===source.generation;
  const local=source.reference-lease.assetReferenceBegin;
  const target=selected&&local>=0&&local<ix.assetCount;
  if(target){
   if(found||lease.cut.missingGroups?.length)return null;found=true;
   const demand=lease.cut.assets[local];
   if(!demand?.active||demand.domain!==null||demand.maximumError!==0)return null;
   const records=lease.cut.descriptor.assetRecords;
   expected=new DataView(records.buffer,records.byteOffset,records.byteLength).getUint32(local*128+104,true);
   if(expected<4||expected>MAX_CERTIFICATE_TRIANGLES)return null;
  }
  let row=0;
  for(const segment of lease.segments){
   const copy=query.copies[copyIndex++];
   if(!copy||copy.buffer!==segment.metadata||copy.firstPrimitive!==global||row+copy.rows>lease.cut.clusters.length)return null;
   for(let j=0;j<copy.rows;j++){
    const cluster=lease.cut.clusters[row++]!;
    const at=ix.clusters+cluster*GEOMETRY_QUERY_CLUSTER_BYTES;
    const group=ix.groups+geometryQueryClusterGroup(ix,cluster)*GEOMETRY_QUERY_GROUP_BYTES;
    const owner=ix.view.getUint32(group+4,true),count=ix.view.getUint32(at+4,true)&65535;
    if(target&&owner===local){
     if(ix.view.getUint32(at,true)!==0xffffffff||count===0)return null; // true source leaves only
     const last=ranges[ranges.length-1];
     if(last&&last.first+last.count===global)ranges[ranges.length-1]={first:last.first,count:last.count+count};
     else ranges.push({first:global,count});
    }
    global+=count;
   }
  }
  if(row!==lease.cut.clusters.length)return null;
 }
 if(!found||copyIndex!==query.copies.length||global!==query.primitives||
   ranges.reduce((sum,r)=>sum+r.count,0)!==expected)return null;
 return {ranges:Object.freeze(ranges.map(r=>Object.freeze(r))),triangles:expected};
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
  const vertices: V[] = [];
  const byKey = new Map<string, number>();
  const triangles: number[][] = [];
  const faceNormals: V[] = [];
  for (let at = 0; at < words.length; at += 9) {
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
    if (new Set(tri).size !== 3) {
      return invalid();
    }
    const a = vertices[tri[0]!]!;
    const b = vertices[tri[1]!]!;
    const c = vertices[tri[2]!]!;
    const normal = cross(sub(b, a), sub(c, a));
    if (normal.every((x) => x === 0n)) {
      return invalid();
    }
    triangles.push(tri);
    faceNormals.push(normal);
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

  const triangleComponentIds = new Uint32Array(triangles.length);
  const components: PackedSolidComponentInfo[] = [];
  let allConvex = true;

  for (let startFace = 0; startFace < triangles.length; startFace++) {
    if (triangleComponentIds[startFace] !== 0) {
      continue;
    }
    const componentId = components.length + 1;
    if (componentId > 255) {
      return invalid();
    }
    const compFaces: number[] = [];
    const compVertices = new Set<number>();
    const stack = [startFace];
    triangleComponentIds[startFace] = componentId;
    while (stack.length > 0) {
      const face = stack.pop()!;
      compFaces.push(face);
      const tri = triangles[face]!;
      compVertices.add(tri[0]!);
      compVertices.add(tri[1]!);
      compVertices.add(tri[2]!);
      for (const adj of neighbors[face]!) {
        if (triangleComponentIds[adj] === 0) {
          triangleComponentIds[adj] = componentId;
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
    components.push(
      Object.freeze({
        componentId,
        triangleCount: compFaces.length,
        convex
      })
    );
  }

  return Object.freeze({
    valid: components.length > 0,
    componentCount: components.length,
    allConvex: components.length > 0 && allConvex,
    components: Object.freeze(components),
    triangleComponentIds
  });
}

/** Verifies the actual packed 36B triangle soup's combinatorial closed,
 * connected oriented 2-manifold and positive signed volume. */
export function certifyPackedSolidShell(words: Uint32Array): boolean {
  const analysis = analyzePackedSolidShells(words);
  return analysis.valid && analysis.componentCount === 1;
}

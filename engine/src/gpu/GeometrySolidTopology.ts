import { decodeMeshletHeaderV5, decodeMeshletPositionsV5, decodeVertexFormatV5, GEOMETRY_V5_MESHLET_HEADER_BYTES } from "../assets/GeometryAbiV5.js";
import { geometryQueryIndex, geometryQueryClusterGroup, decodeGeometryQueryPage, geometryQueryPrimitiveIdentity, verifyGeometryQueryPage } from "../assets/geometry-product/GeometryQueryProduct.js";
import { decodeGeometryProductPageRecordV1, isPageIntegrityPreverifiedV1, type GeometryProductDescriptorV1, type GeometryPageProductV1 } from "../assets/geometry-product/GeometryProductV1.js";
import { releasePreparedPage } from "../assets/geometry-product/GeometryProductResidentAttributes.js";
import { geometryPagePayloadBytes } from "../assets/geometry-product/GeometryPagePayload.js";
import { geometryQueryCut } from "./GeometryQueryCut.js";

/** Exact decoded source triangles -> component identity. This is a topology
 * product, not a radiance cache. Nonconvex or unproved shells remain unknown
 * until a robust intersection/containment solver supports that domain. */
export const MAX_CERTIFICATE_TRIANGLES = 4096;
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
    if (!convex) return invalid();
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


export interface GeometrySolidTopology {
  readonly componentCount: number;
  /** 1-based physical shell ID at the actual authored source primitive. */
  readonly components: Uint32Array;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/** Read only exact source-leaf records from the immutable Product. This does
 * not request GPU pages, decode a coarse proxy or retain a second mesh.
 * Returned topology is independent of camera, material and GPU residency.
 */
export async function readGeometrySolidTopology(
  descriptor: GeometryProductDescriptorV1, asset: number,
  readPage: (page: number) => Promise<GeometryPageProductV1>
): Promise<GeometrySolidTopology | null> {
  const index = geometryQueryIndex(descriptor);
  if (!Number.isSafeInteger(asset) || asset < 0 || asset >= index.assetCount) return null;
  const records = new DataView(descriptor.assetRecords.buffer, descriptor.assetRecords.byteOffset, descriptor.assetRecords.byteLength);
  const count = records.getUint32(asset * 128 + 104, true);
  if (count < 4 || count > MAX_CERTIFICATE_TRIANGLES) return null;
  const cut = geometryQueryCut(descriptor, Array.from({length:index.assetCount}, (_,i)=>({
    active:i===asset, domain:null, maximumError:0
  })), "exact");
  if (cut.primitiveCount !== count || (cut.missingGroups?.length??0)!==0) return null;
  const clustersByPage = new Map<number, number[]>();
  for (const cluster of cut.clusters) {
    const group = geometryQueryClusterGroup(index,cluster);
    const pageId = index.view.getUint32(index.groups+group*64,true);
    let list=clustersByPage.get(pageId);
    if(!list) clustersByPage.set(pageId,list=[]);
    list.push(cluster);
  }
  const positions=new Float32Array(count*9),seen=new Uint8Array(count);
  const groups=new DataView(descriptor.groupDirectory.buffer,descriptor.groupDirectory.byteOffset,descriptor.groupDirectory.byteLength);
  const formats=new DataView(descriptor.vertexFormats.buffer,descriptor.vertexFormats.byteOffset,descriptor.vertexFormats.byteLength);
  for (const [pageId,clusters] of clustersByPage) {
    const page=await readPage(pageId);
    try {
      const expected=decodeGeometryProductPageRecordV1(descriptor,pageId);
      if (page.pageId!==pageId||page.revision!==descriptor.revision||!sameBytes(page.productId,descriptor.productId)||
          !sameBytes(page.decodedHash128,expected.decodedHash128)||
          page.bytes.byteLength!==geometryPagePayloadBytes(descriptor,pageId)||page.queryBytes===undefined) return null;
      if (!isPageIntegrityPreverifiedV1(page)) {
        if (page.decodedPageHash128?.byteLength!==16) return null;
        const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",page.bytes));
        if(!sameBytes(digest.subarray(0,16),page.decodedPageHash128))return null;
      }
      await verifyGeometryQueryPage(descriptor,pageId,page.queryBytes);
      const query=decodeGeometryQueryPage(descriptor,pageId,page.queryBytes);
      for(const cluster of clusters) {
        const groupId=geometryQueryClusterGroup(index,cluster);
        const g=index.groups+groupId*64,c=index.clusters+cluster*8;
        if(index.view.getUint32(g+4,true)!==asset||index.view.getUint32(c,true)!==0xffffffff)return null;
        const row=cluster-index.view.getUint32(g+8,true);
        const offset=groups.getUint32(groupId*16+4,true),bytes=groups.getUint32(groupId*16+8,true);
        const group=new DataView(page.bytes,offset,bytes);
        if(row>=group.getUint16(44,true))return null;
        const header=decodeMeshletHeaderV5(group,group.getUint32(48,true)+row*GEOMETRY_V5_MESHLET_HEADER_BYTES);
        const expectedCount=index.view.getUint32(c+4,true);
        if(header.triangleCount!==(expectedCount&65535)||header.vertexCount!==(expectedCount>>>16))return null;
        const vertices=decodeMeshletPositionsV5(group,header,decodeVertexFormatV5(formats,group.getUint8(47)*16));
        for(let primitive=0;primitive<header.triangleCount;primitive++){
          const identity=geometryQueryPrimitiveIdentity(query,cluster,primitive);
          if(identity>=count||seen[identity]!==0)return null;
          seen[identity]=1;
          for(let corner=0;corner<3;corner++){
            const vertex=group.getUint8(header.triangleByteOffset+primitive*3+corner);
            if(vertex>=header.vertexCount)return null;
            positions.set(vertices.subarray(vertex*3,vertex*3+3),identity*9+corner*3);
          }
        }
      }
    } finally { releasePreparedPage(page); }
  }
  if(seen.some(value=>value!==1))return null;
  const shape=analyzePackedSolidShells(new Uint32Array(positions.buffer));
  return shape.valid?Object.freeze({componentCount:shape.componentCount,components:shape.triangleComponentIds}):null;
}

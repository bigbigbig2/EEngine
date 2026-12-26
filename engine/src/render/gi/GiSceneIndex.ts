import {
  GEOMETRY_QUERY_CLUSTER_BYTES,
  GEOMETRY_QUERY_GROUP_BYTES,
  geometryQueryClusterGroup,
  geometryQueryIndex
} from "../../assets/geometry-product/GeometryQueryProduct.js";
import {
  GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES,
  GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES
} from "../../gpu/GeometryQueryDirectory.js";
import type { GeometryQueryGeometryLease } from "../../gpu/VirtualGeometryResidency.js";
import {
  GI_CWBVH8_LEAF_BYTES,
  GI_CWBVH8_LEAF_WORDS,
  GI_CWBVH8_META_INTERNAL_BIT,
  GI_CWBVH8_META_LEAF_BIT,
  GI_CWBVH8_NODE_BYTES,
  GI_CWBVH8_NODE_WORDS
} from "../../shaders/gi/gi_cwbvh8.js";

/** Amortized per-cluster metadata budget constant (used by GiSceneLease byte estimation). */
/** Private leaf marker, distinct from 0xffffffff dummy and valid directory words. */
export const GI_SCENE_MISSING_SUBTREE_DIRECTORY=0x7ffffffd;
export { GI_MISSING_LEAF_FEEDBACK_WORDS as GI_SCENE_MISSING_FEEDBACK_WORDS } from "../../shaders/gi/gi_missing_leaf_feedback.js";
export interface GiMissingSubtreeRequest {
  readonly leafIndex:number;readonly productTableSlot:number;readonly productGeneration:number;
  readonly groupId:number;readonly pageId:number;
}
export const GI_SCENE_NODE_BYTES = 32;
export const GI_SCENE_ASSET_BYTES = 32;
export const GI_SCENE_NO_INDEX = 0xffffffff;

interface Leaf {
  readonly bounds: readonly [number, number, number, number, number, number];
  readonly directory: number;
  readonly row: number;
  readonly cluster: number;
  readonly missingPage?:number;
  readonly missingProduct?:readonly [number,number];
}

interface BinaryNode {
  readonly bounds: Leaf["bounds"];
  readonly first: number;
  readonly second: number;
  readonly missingPage?:number;
  readonly missingProduct?:readonly [number,number];
}

interface Cwbvh8BuildNode {
  bounds: Leaf["bounds"];
  childNodeBase: number;
  leafBase: number;
  meta: Uint8Array;
  imask: number;
  level: number;
  childBounds: (Leaf["bounds"] | null)[];
}

interface Cwbvh8LeafRecord {
  readonly directory: number;
  readonly row: number;
  readonly bounds: Leaf["bounds"];
  readonly missingPage?:number;
  readonly missingProduct?:readonly [number,number];
}

interface Asset {
  readonly product: number;
  readonly generation: number;
  readonly reference: number;
  readonly local: number;
  root: number;
  readonly distance: readonly [number, number];
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

function floatToBits(v: number): number {
  f32Scratch[0] = v;
  return u32Scratch[0]!;
}

function quantExpByte(extent: number): number {
  const stepRaw = Math.max(extent, 1e-6) / 255;
  const biased = (floatToBits(stepRaw) + 0x007fffff) >>> 23;
  return Math.max(1, Math.min(254, biased));
}

function quantStepFromExp(eByte: number): number {
  u32Scratch[0] = (eByte & 0xff) << 23;
  return f32Scratch[0]!;
}

function boxArea(b: Leaf["bounds"]): number {
  const dx = Math.max(0, b[3] - b[0]);
  const dy = Math.max(0, b[4] - b[1]);
  const dz = Math.max(0, b[5] - b[2]);
  return dx * dy + dy * dz + dz * dx;
}

export interface GiSceneCwbvh8Index {
  readonly nodeWords: Uint32Array<ArrayBuffer>;
  readonly leafWords: Uint32Array<ArrayBuffer>;
  readonly missingLeafBounds: Float32Array<ArrayBuffer> | null;
  readonly missingSubtreeCount:number;
  readonly missingRequests:readonly GiMissingSubtreeRequest[];
  readonly assetWords: Uint32Array<ArrayBuffer>;
  readonly order: Uint32Array<ArrayBuffer>;
  readonly copies: readonly {
    readonly buffer: GPUBuffer;
    readonly offset: number;
    readonly firstPrimitive: number;
    readonly productPrimitive: number;
    readonly rows: number;
  }[];
  readonly primitives: number;
  readonly directoryBytes: number;
  readonly assets: number;
  readonly cwbvh8NodeCount: number;
  readonly cwbvh8LeafCount: number;
}

export interface GiSceneTraversalStackCertificate {
  readonly maxEntries:number;
  readonly nodeCount:number;
  readonly rootCount:number;
  readonly emptyRoots:number;
  readonly potentialMicroLeaves:number;
  readonly maySubdivide:boolean;
}

/** Exact conservative LDS entry bound for the current retained packed outer
 * topology, not a measured ray distribution or a generic depth estimate.
 * Every possible active TLAS leaf resolves one of these actual asset roots
 * (or the existing Missing/empty sentinel); one BLAS starts with sp=0.
 * GPU refit changes bounds, not packed child/leaf identities. WPO can change
 * which boxes hit but the all-hit upper bound includes every subset.
 *
 * A pending internal sibling MASK consumes ONE stack entry at each ancestor.
 * The standalone trace drains triGroup before nodeGroup: M micro-tree leaves
 * at one outer node may defer M roots (M-1 if there is no internal child),
 * not merely another two geometric levels. A GPU micro root has up to four
 * internal child groups, each with only plain triangle leaves, hence at most
 * one additional internal sibling MASK entry. Missing sentinels never push.
 * Fail closed on an unverified packed topology or ordering.
 */
export function giScenePackedTraversalStackCertificate(index:GiSceneCwbvh8Index,maySubdivide:boolean):GiSceneTraversalStackCertificate|null{
  const {nodeWords,leafWords,assetWords,order,cwbvh8NodeCount:n,cwbvh8LeafCount:l}=index;
  const levels=order[0];
  if(levels===undefined||levels>n||1+levels*2>order.length||
    nodeWords.length!==n*GI_CWBVH8_NODE_WORDS||leafWords.length<l*GI_CWBVH8_LEAF_WORDS||
    assetWords[0]!==index.assets||assetWords.length!==4+index.assets*GI_SCENE_ASSET_BYTES/4)return null;
  const bound=new Int32Array(n);bound.fill(-1);
  let nodeCount=0,potentialMicroLeaves=0;
  for(let level=0;level<levels;level++){
    const start=order[1+level*2]!,count=order[2+level*2]!;
    if(start<1+levels*2||start+count>order.length)return null;
    for(let i=0;i<count;i++){
      const node=order[start+i]!;
      if(node>=n||bound[node]!==-1)return null;
      const off=node*GI_CWBVH8_NODE_WORDS,childBase=nodeWords[off+4]!,leafBase=nodeWords[off+5]!;
      let k=0,m=0,internalMask=0,c=0,childOffsets=0,leafOffsets=0;
      for(let slot=0;slot<8;slot++){
        const meta=(nodeWords[off+6+(slot>>>2)]!>>>((slot&3)*8))&255;
        if(meta===0)continue;
        const local=meta&31,kind=meta&0xe0;
        if(local>=8)return null;
        if(kind===GI_CWBVH8_META_INTERNAL_BIT){
          const child=childBase+local;
          if(child>=n||bound[child]===-1||(childOffsets&(1<<local))!==0)return null;
          childOffsets|=1<<local;k++;internalMask|=1<<slot;c=Math.max(c,bound[child]!);
        }else if(kind===GI_CWBVH8_META_LEAF_BIT){
          const leaf=leafBase+local;
          if(leaf>=l||(leafOffsets&(1<<local))!==0)return null;
          leafOffsets|=1<<local;
          const directory=leafWords[leaf*GI_CWBVH8_LEAF_WORDS]!;
          if(directory!==GI_SCENE_MISSING_SUBTREE_DIRECTORY){
            if(directory===GI_SCENE_NO_INDEX||directory*4>=index.directoryBytes||leafWords[leaf*GI_CWBVH8_LEAF_WORDS+3]!==0)return null;
            // GPU build only subdivides valid real leaves with triCount>4.
            // Counting every real leaf is conservative even without reading
            // the immutable per-leaf triangle count from the GPU directory.
            if(maySubdivide){m++;potentialMicroLeaves++;}
          }
        }else return null;
      }
      if((nodeWords[off+3]!>>>24)!==internalMask)return null;
      const siblings=k>1?1:0;
      const internal=k>0?siblings+c:0;
      const micro=m>0?siblings+m-(k>0?0:1)+1:0;
      bound[node]=Math.max(internal,micro);nodeCount++;
    }
  }
  let rootCount=0,emptyRoots=0,maxEntries=0;
  let previous:readonly number[]|null=null;
  for(let i=0;i<index.assets;i++){
    const at=4+i*GI_SCENE_ASSET_BYTES/4,key=[assetWords[at]!,assetWords[at+1]!,assetWords[at+2]!],r=assetWords[at+4]!;
    // Actual TLAS binary search can resolve only this key table's roots.
    if(previous&&(previous[0]!>key[0]!||(previous[0]===key[0]&&(previous[1]!>key[1]!||
      (previous[1]===key[1]&&previous[2]!>key[2]!)))))return null;
    previous=key;
    if(r===GI_SCENE_NO_INDEX){emptyRoots++;continue;}
    if(r>=n||bound[r]===-1)return null;
    rootCount++;maxEntries=Math.max(maxEntries,bound[r]!);
  }
  if(rootCount>0&&nodeCount!==n)return null;
  if(rootCount===0&&nodeCount!==0)return null;
  return Object.freeze({maxEntries,nodeCount,rootCount,emptyRoots,potentialMicroLeaves,maySubdivide});
}

/**
 * Builds the unified `Merged-CWBVH-8` BLAS topology for all active leased assets:
 * 1. Constructs a deterministic surface-area binary tree over each asset's cluster leaves.
 * 2. Collapses each binary tree into 8-wide quantized `Merged-CWBVH-8` nodes (`80 B` each)
 *    with contiguous internal children (`childNodeBase`) and contiguous `16 B` leaf descriptors
 *    (`leafBase`), plus bottom-up level ordering for GPU tight-cluster refit & re-quantization.
 */
export function giSceneIndex(
  leases: readonly GeometryQueryGeometryLease[],
  maximumBytes: number,
  distanceOffsets: ReadonlyMap<GeometryQueryGeometryLease, ReadonlyMap<number, readonly [number, number]>> = new Map(),
  _wide = false
): GiSceneCwbvh8Index {
  const minimum = leases.reduce(
    (total, lease) =>
      total +
      lease.metadataByteLength +
      lease.cut.assets.length * GI_SCENE_ASSET_BYTES +
      Math.max(1, Math.ceil(lease.cut.clusters.length / 4)) * GI_CWBVH8_NODE_BYTES +
      lease.cut.clusters.length * GI_CWBVH8_LEAF_BYTES+
      (lease.cut.missingGroups?.length??0)*(3*GI_CWBVH8_LEAF_BYTES+GI_CWBVH8_NODE_BYTES+32),
    0
  );
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < minimum) {
    throw new RangeError("GI scene index exceeds its admitted metadata budget");
  }

  const binNodes: BinaryNode[] = [];
  const assets: Asset[] = [];
  const copies: {
    buffer: GPUBuffer;
    offset: number;
    firstPrimitive: number;
    productPrimitive: number;
    rows: number;
  }[] = [];
  let directoryBytes = 0;
  let primitives = 0;

  function buildBinary(leaves: Leaf[], first: number, end: number): number {
    if (end - first === 1) {
      const leaf = leaves[first]!;
      return binNodes.push({
        bounds: leaf.bounds,
        first: (leaf.directory | 0x80000000) >>> 0,
        second: leaf.row,
        missingPage:leaf.missingPage,missingProduct:leaf.missingProduct
      }) - 1;
    }
    const bounds: [number, number, number, number, number, number] = [
      Infinity,
      Infinity,
      Infinity,
      -Infinity,
      -Infinity,
      -Infinity
    ];
    for (let index = first; index < end; index++) {
      const leaf = leaves[index]!;
      for (let axis = 0; axis < 3; axis++) {
        bounds[axis] = Math.min(bounds[axis]!, leaf.bounds[axis]!);
        bounds[axis + 3] = Math.max(bounds[axis + 3]!, leaf.bounds[axis + 3]!);
      }
    }
    let splitAxis = 0;
    for (let axis = 1; axis < 3; axis++) {
      if (bounds[axis + 3]! - bounds[axis]! > bounds[splitAxis + 3]! - bounds[splitAxis]!) {
        splitAxis = axis;
      }
    }
    const sorted = leaves
      .slice(first, end)
      .sort(
        (left, right) =>
          left.bounds[splitAxis]! +
          left.bounds[splitAxis + 3]! -
          (right.bounds[splitAxis]! + right.bounds[splitAxis + 3]!) ||
          left.cluster - right.cluster
      );
    for (let index = first; index < end; index++) {
      leaves[index] = sorted[index - first]!;
    }
    const middle = first + Math.floor((end - first) / 2);
    const left = buildBinary(leaves, first, middle);
    const right = buildBinary(leaves, middle, end);
    return binNodes.push({ bounds, first: left, second: right }) - 1;
  }

  for (const lease of leases) {
    const index = geometryQueryIndex(lease.cut.descriptor);
    const byAsset = Array.from({ length: index.assetCount }, (): Leaf[] => []);
    let begin = 0;
    for (const segment of lease.segments) {
      const rows =
        (segment.queryTrianglePrefixWordOffset * 4 - GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES) /
        GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES;
      if (!Number.isInteger(rows) || rows < 0 || begin + rows > lease.cut.clusters.length) {
        throw new RangeError("GI query segment disagrees with its immutable cut");
      }
      const word = directoryBytes / 4;
      const firstPrimitive = primitives;
      const activeAssets = segment.queryAssets.filter((asset) => asset.cutCount !== 0);
      const productPrimitive =
        activeAssets.length === 0
          ? 0
          : Math.min(...activeAssets.map((asset) => asset.primitiveBegin));
      copies.push({
        buffer: segment.metadata,
        offset: directoryBytes,
        firstPrimitive,
        productPrimitive: rows === 0 ? 0 : productPrimitive,
        rows
      });
      directoryBytes += segment.metadata.size;
      for (let row = 0; row < rows; row++) {
        const cluster = lease.cut.clusters[begin + row]!;
        const group = index.groups + geometryQueryClusterGroup(index, cluster) * GEOMETRY_QUERY_GROUP_BYTES;
        const assetLocal = index.view.getUint32(group + 4, true);
        const toleratesCoarse = (lease.cut.assets[assetLocal]?.maximumError ?? 0) > 0;
        if (
          !toleratesCoarse &&
          index.view.getUint32(index.clusters + cluster * GEOMETRY_QUERY_CLUSTER_BYTES, true) !== GI_SCENE_NO_INDEX
        ) {
          throw new Error("GI query index requires exact Product leaves");
        }
        primitives += index.view.getUint32(index.clusters + cluster * GEOMETRY_QUERY_CLUSTER_BYTES + 4, true) & 65535;
        const bounds: Leaf["bounds"] = [
          index.view.getFloat32(group + 32, true),
          index.view.getFloat32(group + 36, true),
          index.view.getFloat32(group + 40, true),
          index.view.getFloat32(group + 44, true),
          index.view.getFloat32(group + 48, true),
          index.view.getFloat32(group + 52, true)
        ];
        byAsset[assetLocal]!.push({ bounds, directory: word, row, cluster });
      }
      begin += rows;
    }
    if (begin !== lease.cut.clusters.length) {
      throw new Error("GI query index omitted an exact cut row");
    }
    for(const group of lease.cut.missingGroups??[]){
      if(group<0||group>=index.groupCount)throw new RangeError("Missing query group escapes Product");
      const at=index.groups+group*GEOMETRY_QUERY_GROUP_BYTES;
      const local=index.view.getUint32(at+4,true);
      if(!lease.cut.assets[local]?.active)throw new Error("Missing query subtree has no active exact asset");
      const bounds:Leaf["bounds"]=[index.view.getFloat32(at+32,true),index.view.getFloat32(at+36,true),
        index.view.getFloat32(at+40,true),index.view.getFloat32(at+44,true),index.view.getFloat32(at+48,true),index.view.getFloat32(at+52,true)];
      byAsset[local]!.push({bounds,directory:GI_SCENE_MISSING_SUBTREE_DIRECTORY,row:group,cluster:0xffffffff,
        missingPage:index.view.getUint32(at,true),missingProduct:[lease.productTableSlot,lease.productGeneration]});
    }
    for (const [local, demand] of lease.cut.assets.entries()) {
      if (!demand.active || demand.domain !== null) {
        continue;
      }
      const leaves = byAsset[local]!;
      assets.push({
        product: lease.productTableSlot,
        generation: lease.productGeneration,
        reference: lease.assetReferenceBegin + local,
        local,
        root: leaves.length === 0 ? GI_SCENE_NO_INDEX : buildBinary(leaves, 0, leaves.length),
        distance: distanceOffsets.get(lease)?.get(local) ?? [GI_SCENE_NO_INDEX, GI_SCENE_NO_INDEX]
      });
    }
  }

  assets.sort(
    (left, right) =>
      left.product - right.product || left.generation - right.generation || left.reference - right.reference
  );
  for (let index = 1; index < assets.length; index++) {
    const left = assets[index - 1]!;
    const right = assets[index]!;
    if (left.product === right.product && left.generation === right.generation && left.reference === right.reference) {
      throw new Error("GI scene index has duplicate Product asset identity");
    }
  }

  // Collapse each asset's binary tree into 8-wide Merged-CWBVH-8 nodes with contiguous children.
  const cwbvhNodes: Cwbvh8BuildNode[] = [];
  const cwbvhLeaves: Cwbvh8LeafRecord[] = [];

  function allocEmptyNode(): Cwbvh8BuildNode {
    return {
      bounds: [0, 0, 0, 0, 0, 0],
      childNodeBase: 0,
      leafBase: 0,
      meta: new Uint8Array(8),
      imask: 0,
      level: 0,
      childBounds: [null, null, null, null, null, null, null, null]
    };
  }

  function collapseToCwbvh8(binRoot: number, targetIndex: number): number {
    const children: number[] = [binRoot];
    while (children.length < 8) {
      let openSlot = -1;
      let bestArea = -1;
      for (let i = 0; i < children.length; i++) {
        const bn = binNodes[children[i]!]!;
        if ((bn.first & 0x80000000) === 0) {
          const a = boxArea(bn.bounds);
          if (a > bestArea) {
            bestArea = a;
            openSlot = i;
          }
        }
      }
      if (openSlot < 0) {
        break;
      }
      const opened = binNodes[children[openSlot]!]!;
      children.splice(openSlot, 1, opened.first, opened.second);
    }

    const internalBinIds: number[] = [];
    const internalSlots: number[] = [];
    const leafBinIds: number[] = [];
    const leafSlots: number[] = [];
    for (let k = 0; k < children.length; k++) {
      const bn = binNodes[children[k]!]!;
      if ((bn.first & 0x80000000) === 0) {
        internalBinIds.push(children[k]!);
        internalSlots.push(k);
      } else {
        leafBinIds.push(children[k]!);
        leafSlots.push(k);
      }
    }

    const childNodeBase = cwbvhNodes.length;
    for (let i = 0; i < internalBinIds.length; i++) {
      cwbvhNodes.push(allocEmptyNode());
    }
    const leafBase = cwbvhLeaves.length;
    for (let i = 0; i < leafBinIds.length; i++) {
      const bn = binNodes[leafBinIds[i]!]!;
      cwbvhLeaves.push({
        directory: bn.first & 0x7fffffff,
        row: bn.second,
        bounds: bn.bounds,
        missingPage:bn.missingPage,missingProduct:bn.missingProduct
      });
    }

    const node = cwbvhNodes[targetIndex]!;
    node.childNodeBase = childNodeBase;
    node.leafBase = leafBase;
    node.bounds = binNodes[binRoot]!.bounds;
    let maxChildLevel = -1;

    for (let i = 0; i < internalBinIds.length; i++) {
      const k = internalSlots[i]!;
      const childIdx = childNodeBase + i;
      const childLevel = collapseToCwbvh8(internalBinIds[i]!, childIdx);
      node.meta[k] = GI_CWBVH8_META_INTERNAL_BIT | i;
      node.imask |= 1 << k;
      node.childBounds[k] = cwbvhNodes[childIdx]!.bounds;
      if (childLevel > maxChildLevel) {
        maxChildLevel = childLevel;
      }
    }
    for (let i = 0; i < leafBinIds.length; i++) {
      const k = leafSlots[i]!;
      node.meta[k] = GI_CWBVH8_META_LEAF_BIT | i;
      node.childBounds[k] = cwbvhLeaves[leafBase + i]!.bounds;
    }

    node.level = maxChildLevel + 1;
    return node.level;
  }

  for (const asset of assets) {
    if (asset.root !== GI_SCENE_NO_INDEX) {
      const rootIdx = cwbvhNodes.length;
      cwbvhNodes.push(allocEmptyNode());
      collapseToCwbvh8(asset.root, rootIdx);
      asset.root = rootIdx;
    }
  }

  // The finite inline continuation stores 32 child slots. The median-split outer
  // topology cannot add more depth than its binary tree; GPU micro trees add <= 2.
  // Reject impossible topology before publishing any packed 24-bit node/leaf identity.
  if (cwbvhNodes.some(node => node.level + 2 >= 32) ||
      cwbvhNodes.length + cwbvhLeaves.length * 5 >= 0x00ffffff ||
      cwbvhLeaves.length * 33 >= 0x00ffffff) {
    throw new RangeError("GI merged geometry exceeds finite packed traversal domain");
  }

  // Pack 80 B Merged-CWBVH-8 nodes (initial conservative quantization; tightened on GPU by gi_cwbvh8_refit_quantize).
  const nodeCount = Math.max(1, cwbvhNodes.length);
  const nodeWords = new Uint32Array(nodeCount * GI_CWBVH8_NODE_WORDS);
  for (let ni = 0; ni < cwbvhNodes.length; ni++) {
    const node = cwbvhNodes[ni]!;
    const pLow = [node.bounds[0], node.bounds[1], node.bounds[2]];
    const pHigh = [node.bounds[3], node.bounds[4], node.bounds[5]];
    const ex = quantExpByte(pHigh[0]! - pLow[0]!);
    const ey = quantExpByte(pHigh[1]! - pLow[1]!);
    const ez = quantExpByte(pHigh[2]! - pLow[2]!);
    const invX = 1 / quantStepFromExp(ex);
    const invY = 1 / quantStepFromExp(ey);
    const invZ = 1 / quantStepFromExp(ez);

    let metaLo = 0;
    let metaHi = 0;
    let qLoX0 = 0, qLoX1 = 0, qHiX0 = 0, qHiX1 = 0;
    let qLoY0 = 0, qLoY1 = 0, qHiY0 = 0, qHiY1 = 0;
    let qLoZ0 = 0, qLoZ1 = 0, qHiZ0 = 0, qHiZ1 = 0;
    for (let k = 0; k < 8; k++) {
      const m = node.meta[k]!;
      const sh = (k & 3) * 8;
      if (k < 4) {
        metaLo |= m << sh;
      } else {
        metaHi |= m << sh;
      }
      const cb = node.childBounds[k];
      if (cb === null || cb === undefined) {
        continue;
      }
      const lx = Math.max(0, Math.min(255, Math.floor((cb[0] - pLow[0]!) * invX)));
      const hx = Math.max(0, Math.min(255, Math.ceil((cb[3] - pLow[0]!) * invX)));
      const ly = Math.max(0, Math.min(255, Math.floor((cb[1] - pLow[1]!) * invY)));
      const hy = Math.max(0, Math.min(255, Math.ceil((cb[4] - pLow[1]!) * invY)));
      const lz = Math.max(0, Math.min(255, Math.floor((cb[2] - pLow[2]!) * invZ)));
      const hz = Math.max(0, Math.min(255, Math.ceil((cb[5] - pLow[2]!) * invZ)));
      if (k < 4) {
        qLoX0 |= lx << sh;
        qHiX0 |= hx << sh;
        qLoY0 |= ly << sh;
        qHiY0 |= hy << sh;
        qLoZ0 |= lz << sh;
        qHiZ0 |= hz << sh;
      } else {
        qLoX1 |= lx << sh;
        qHiX1 |= hx << sh;
        qLoY1 |= ly << sh;
        qHiY1 |= hy << sh;
        qLoZ1 |= lz << sh;
        qHiZ1 |= hz << sh;
      }
    }
    const base = ni * GI_CWBVH8_NODE_WORDS;
    nodeWords[base + 0] = floatToBits(pLow[0]!);
    nodeWords[base + 1] = floatToBits(pLow[1]!);
    nodeWords[base + 2] = floatToBits(pLow[2]!);
    nodeWords[base + 3] = (ex | (ey << 8) | (ez << 16) | (node.imask << 24)) >>> 0;
    nodeWords[base + 4] = node.childNodeBase >>> 0;
    nodeWords[base + 5] = node.leafBase >>> 0;
    nodeWords[base + 6] = metaLo >>> 0;
    nodeWords[base + 7] = metaHi >>> 0;
    nodeWords[base + 8] = qLoX0 >>> 0;
    nodeWords[base + 9] = qLoX1 >>> 0;
    nodeWords[base + 10] = qHiX0 >>> 0;
    nodeWords[base + 11] = qHiX1 >>> 0;
    nodeWords[base + 12] = qLoY0 >>> 0;
    nodeWords[base + 13] = qLoY1 >>> 0;
    nodeWords[base + 14] = qHiY0 >>> 0;
    nodeWords[base + 15] = qHiY1 >>> 0;
    nodeWords[base + 16] = qLoZ0 >>> 0;
    nodeWords[base + 17] = qLoZ1 >>> 0;
    nodeWords[base + 18] = qHiZ0 >>> 0;
    nodeWords[base + 19] = qHiZ1 >>> 0;
  }

  const leafCount = Math.max(1, cwbvhLeaves.length);
  const missingSubtreeCount=cwbvhLeaves.filter(leaf=>leaf.directory===GI_SCENE_MISSING_SUBTREE_DIRECTORY).length;
  // Missing bound records are stored in the same private binding after the
  // logical traversal leaves; no extra per-ray buffer bind or vertex payload.
  const leafWords = new Uint32Array((leafCount+missingSubtreeCount*2) * GI_CWBVH8_LEAF_WORDS);
  const missingLeafBounds=missingSubtreeCount===0?null:new Float32Array(leafCount*8);
  const missingRequests:GiMissingSubtreeRequest[]=[];
  if (cwbvhLeaves.length === 0) {
    leafWords[0] = GI_SCENE_NO_INDEX;
  } else {
    for (let li = 0; li < cwbvhLeaves.length; li++) {
      const leaf = cwbvhLeaves[li]!;
      const at = li * GI_CWBVH8_LEAF_WORDS;
      leafWords[at + 0] = leaf.directory >>> 0;
      leafWords[at + 1] = leaf.row >>> 0;
      leafWords[at + 2] = leaf.missingPage??0;
      leafWords[at + 3] = 0;
      if(leaf.directory===GI_SCENE_MISSING_SUBTREE_DIRECTORY){
        const boundIndex=leafCount+missingRequests.length*2;
        leafWords[at+3]=boundIndex;
        const bound=boundIndex*GI_CWBVH8_LEAF_WORDS;
        for(let axis=0;axis<3;axis++){
          leafWords[bound+axis]=floatToBits(leaf.bounds[axis]!);
          leafWords[bound+4+axis]=floatToBits(leaf.bounds[axis+3]!);
        }
        const product=leaf.missingProduct!;
        missingRequests.push({leafIndex:li,productTableSlot:product[0],productGeneration:product[1],
          groupId:leaf.row,pageId:leaf.missingPage!});
        missingLeafBounds!.set([leaf.bounds[0],leaf.bounds[1],leaf.bounds[2],0,
          leaf.bounds[3],leaf.bounds[4],leaf.bounds[5],0],li*8);
      }
    }
  }

  const assetWords = new Uint32Array(4 + (assets.length * GI_SCENE_ASSET_BYTES) / 4);
  assetWords[0] = assets.length;
  for (const [index, asset] of assets.entries()) {
    assetWords.set(
      [asset.product, asset.generation, asset.reference, asset.local, asset.root, asset.distance[0], asset.distance[1], 0],
      4 + (index * GI_SCENE_ASSET_BYTES) / 4
    );
  }

  const levels: number[][] = [];
  for (let ni = 0; ni < cwbvhNodes.length; ni++) {
    const lvl = cwbvhNodes[ni]!.level;
    (levels[lvl] ??= []).push(ni);
  }
  const order = new Uint32Array(Math.max(4, 1 + levels.length * 2 + cwbvhNodes.length));
  order[0] = levels.length;
  let cursor = 1 + levels.length * 2;
  for (let level = 0; level < levels.length; level++) {
    const indices = levels[level] ?? [];
    order.set([cursor, indices.length], 1 + level * 2);
    order.set(indices, cursor);
    cursor += indices.length;
  }

  return {
    nodeWords,
    leafWords,
    missingLeafBounds,
    missingSubtreeCount,
    missingRequests:Object.freeze(missingRequests),
    assetWords,
    order,
    copies,
    primitives,
    directoryBytes: Math.max(4, directoryBytes),
    assets: assets.length,
    cwbvh8NodeCount: nodeCount,
    cwbvh8LeafCount: leafCount
  };
}

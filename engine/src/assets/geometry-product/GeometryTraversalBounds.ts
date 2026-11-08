import {
  hierarchyNodeChildCountV4,
  hierarchyNodeChildStartV4,
  hierarchyNodeGroupIdV4,
  hierarchyNodeIsGroupV4,
  hierarchyNodeMeshletCountV4
} from "../GeometryAbiV4.js";
import type { GeometryProductDescriptorV1 } from "./GeometryProductV1.js";
import { geometryGroupTopology, type GeometryGroupTopology } from "./GeometryGroupTopology.js";
import { geometryControlIndex, type GeometryControlIndex } from "./GeometryControlIndex.js";

/** Device-local capacity certificate. Page-map mutations touch only changed
 * group leaves and their spatial ancestors, never the whole Product directory.
 * Counts bound all legal cuts of the current effective residency snapshot. */
export class GeometryTraversalBounds {
  readonly counts: Float64Array;
  /** Effective groups plus the first missing refinement frontier. Includes
   * inactive siblings that a live spatial parent must enqueue before testing. */
  readonly queueNodes: Uint32Array;
  readonly frontierBits: Uint32Array;
  readonly assetCutBounds: Float64Array;
  private readonly groupCutBounds: Float64Array;
  private readonly graph: GeometryControlIndex;
  private readonly children: Uint32Array;
  private readonly topology: GeometryGroupTopology;
  private readonly parents: Int32Array;
  private readonly groupNodes: Int32Array;
  private readonly groupCounts: Uint16Array;
  revision = 1;

  constructor(descriptor: GeometryProductDescriptorV1) {
    const data = new DataView(
      descriptor.hierarchyNodes.buffer,
      descriptor.hierarchyNodes.byteOffset,
      descriptor.hierarchyNodes.byteLength
    );
    const nodes = data.byteLength / 48;
    const groups = descriptor.groupDirectory.byteLength / 16;
    this.topology = geometryGroupTopology(descriptor);
    this.graph = geometryControlIndex(descriptor);
    this.assetCutBounds = new Float64Array(descriptor.assetRecords.byteLength / 128);
    this.groupCutBounds = new Float64Array(groups);
    this.counts = new Float64Array(nodes);
    this.queueNodes = new Uint32Array(nodes);
    this.frontierBits = new Uint32Array(Math.ceil(nodes / 32));
    this.children = new Uint32Array(nodes);
    this.parents = new Int32Array(nodes).fill(-1);
    this.groupNodes = new Int32Array(groups).fill(-1);
    this.groupCounts = new Uint16Array(groups);
    for (let node = 0; node < nodes; node++) {
      const packed = data.getUint32(node * 48 + 44, true);
      if (hierarchyNodeIsGroupV4(packed)) {
        const group = hierarchyNodeGroupIdV4(packed);
        if (group >= groups || this.groupNodes[group] !== -1)
          throw new Error("Invalid spatial group ownership");
        this.groupNodes[group] = node;
        this.groupCounts[group] = hierarchyNodeMeshletCountV4(packed);
      } else {
        const begin = hierarchyNodeChildStartV4(packed),
          count = hierarchyNodeChildCountV4(packed);
        this.children[node] = packed;
        if (begin + count > nodes) throw new Error("Invalid spatial child range");
        for (let child = begin; child < begin + count; child++) {
          if (this.parents[child] !== -1 || child === node) throw new Error("Repeated spatial child");
          this.parents[child] = node;
        }
      }
    }
    for (let group = 0; group < groups; group++) {
      if (this.topology.roots[group]) this.updateFrontier(group, true);
    }
    // Recursive complementary bounds assume a downward-closed metric cut.
    // Accepted external Products need not have a strict sphere-containment
    // witness (f32 donor rounding can also miss it). Such assets retain the
    // full effective-cluster sum, without changing their selection or quality.
    const graph = this.graph, view = graph.view;
    for (let group = 0; group < groups; group++) {
      const at = graph.groups + group * 80;
      const px = view.getFloat32(at + 32, true), py = view.getFloat32(at + 36, true);
      const pz = view.getFloat32(at + 40, true), pr = view.getFloat32(at + 44, true);
      const parentError = view.getFloat32(at + 28, true);
      for (let edge = this.topology.childOffsets[group]!; edge < this.topology.childOffsets[group + 1]!; edge++) {
        const fine = this.topology.children[edge]!;
        const child = graph.groups + fine * 80;
        const childError = view.getFloat32(child + 28, true);
        const cx = view.getFloat32(child + 32, true), cy = view.getFloat32(child + 36, true);
        const cz = view.getFloat32(child + 40, true), cr = view.getFloat32(child + 44, true);
        const equalSphere = px === cx && py === cy && pz === cz && pr === cr;
        const distance = Math.hypot(px - cx, py - cy, pz - cz);
        const guard = (Math.hypot(px, py, pz, pr) + Math.hypot(cx, cy, cz, cr)) * 0.000003814697265625;
        if (parentError < childError || (!equalSphere && distance + cr + guard > pr)) {
          this.assetCutBounds[view.getUint32(at + 4, true)] = Infinity;
        }
      }
    }
  }

  private updateFrontier(group: number, enabled: boolean): void {
    let node = this.groupNodes[group]!;
    this.setQueueBound(node, Number(enabled));
    for (let depth = 0; (node = this.parents[node]!) !== -1; depth++) {
      if (depth >= 128) throw new Error("Spatial frontier certificate contains a cycle");
      const packed = this.children[node]!;
      const begin = hierarchyNodeChildStartV4(packed), count = hierarchyNodeChildCountV4(packed);
      let total = 0, live = false;
      for (let child = begin; child < begin + count; child++) {
        const bound = this.queueNodes[child]!;
        total += bound;
        live ||= bound !== 0;
      }
      // A wave at this subtree is either its immediate children (including
      // inactive siblings), or a deeper wave bounded by the sum of child peaks.
      // This also bounds the cumulative live group queue (one per leaf).
      this.setQueueBound(node, live ? Math.max(count, total) : 0);
    }
  }

  private setQueueBound(node: number, bound: number): void {
    this.queueNodes[node] = bound;
    const word = node >>> 5, bit = 1 << (node & 31);
    this.frontierBits[word] = bound ? this.frontierBits[word]! | bit : this.frontierBits[word]! & ~bit;
  }

  update(changed: ReadonlyMap<number, boolean>): void {
    if (!changed.size) return;
    for (const [group, effective] of changed) {
      const leaf = this.groupNodes[group];
      if (leaf === undefined || leaf < 0) throw new Error("Effective group has no spatial leaf");
      const delta = (effective ? this.groupCounts[group]! : 0) - this.counts[leaf]!;
      let node = leaf,
        depth = 0;
      while (node !== -1) {
        if (++depth > 128) throw new Error("Spatial capacity certificate contains a cycle");
        this.counts[node] = this.counts[node]! + delta;
        node = this.parents[node]!;
      }
    }
    const affected = new Set<number>();
    for (const group of changed.keys()) {
      affected.add(group);
      for (let edge = this.topology.childOffsets[group]!; edge < this.topology.childOffsets[group + 1]!; edge++) {
        affected.add(this.topology.children[edge]!);
      }
    }
    for (const group of affected) {
      let enabled = this.topology.roots[group] !== 0 || this.counts[this.groupNodes[group]!]! !== 0;
      for (let edge = this.topology.parentOffsets[group]!; !enabled && edge < this.topology.parentOffsets[group + 1]!; edge++) {
        const parent = this.topology.parents[edge]!;
        const parentNode = this.groupNodes[parent]!;
        enabled = this.counts[parentNode]! !== 0;
      }
      this.updateFrontier(group, enabled);
    }
    this.updateCutBounds(changed);
    this.revision++;
  }

  private updateCutBounds(changed: ReadonlyMap<number, boolean>): void {
    const affected = new Set(changed.keys()), queue = [...affected];
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const group = queue[cursor]!;
      for (let edge = this.topology.parentOffsets[group]!; edge < this.topology.parentOffsets[group + 1]!; edge++) {
        const parent = this.topology.parents[edge]!;
        if (!affected.has(parent)) { affected.add(parent); queue.push(parent); }
      }
    }
    const graph = this.graph, view = graph.view;
    // Immutable clod DAG has strictly decreasing LOD on refine edges.
    queue.sort((a, b) => view.getUint32(graph.groups + a * 80 + 20, true) -
      view.getUint32(graph.groups + b * 80 + 20, true));
    const coarseCounts = new Map<number, number>();
    for (const group of queue) {
      const at = graph.groups + group * 80;
      let bound = 0;
      if (this.counts[this.groupNodes[group]!]! !== 0) {
        const first = view.getUint32(at + 8, true), count = view.getUint32(at + 12, true);
        coarseCounts.clear();
        for (let cluster = first; cluster < first + count; cluster++) {
          const fine = view.getUint32(graph.clusters + cluster * 16, true);
          if (fine === 0xffffffff) bound++;
          else coarseCounts.set(fine, (coarseCounts.get(fine) ?? 0) + 1);
        }
        // Complementarity replaces all this group's refs to one fine group
        // together. Shared DAG descendants can be counted more than once
        // through parents/roots: that only enlarges this certificate.
        for (const [fine, coarse] of coarseCounts) bound += Math.max(coarse, this.groupCutBounds[fine]!);
      }
      if (!Number.isSafeInteger(bound)) throw new RangeError("Refinement cut certificate exceeds exact host integers");
      const delta = bound - this.groupCutBounds[group]!;
      this.groupCutBounds[group] = bound;
      if (this.topology.roots[group]) {
        const asset = view.getUint32(at + 4, true);
        if (Number.isFinite(this.assetCutBounds[asset])) {
          this.assetCutBounds[asset] = this.assetCutBounds[asset]! + delta;
        }
      }
    }
  }
}

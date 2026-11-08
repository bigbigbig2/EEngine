import { geometryControlIndex } from "./GeometryControlIndex.js";
import type { GeometryProductDescriptorV1 } from "./GeometryProductV1.js";

export interface GeometryGroupTopology {
  readonly parentOffsets: Uint32Array;
  readonly parents: Uint32Array;
  readonly childOffsets: Uint32Array;
  readonly children: Uint32Array;
  readonly pages: Uint32Array;
  readonly roots: Uint8Array;
  readonly byteLength: number;
}
const topologies = new WeakMap<GeometryProductDescriptorV1, GeometryGroupTopology>();

/** Immutable refine dependencies are derived once per CPU Product publication,
 * then shared by device-local readiness state. CSR avoids one JS array per group. */
export function geometryGroupTopology(descriptor: GeometryProductDescriptorV1): GeometryGroupTopology {
  const cached = topologies.get(descriptor);
  if (cached) return cached;
  const graph = geometryControlIndex(descriptor);
  const pages = new Uint32Array(graph.groupCount),
    roots = new Uint8Array(graph.groupCount);
  const clusterGroups = new Uint32Array(graph.clusterCount);
  for (let group = 0; group < graph.groupCount; group++) {
    const at = graph.groups + group * 80;
    pages[group] = graph.view.getUint32(at, true);
    const begin = graph.view.getUint32(at + 8, true),
      count = graph.view.getUint32(at + 12, true);
    clusterGroups.fill(group, begin, begin + count);
  }
  for (const root of graph.roots) roots[root] = 1;
  const parentOffsets = new Uint32Array(graph.groupCount + 1);
  const childOffsets = new Uint32Array(graph.groupCount + 1);
  const marks = new Uint32Array(graph.groupCount);
  for (let group = 0; group < graph.groupCount; group++) {
    const stamp = group + 1;
    for (let edge = graph.incomingOffsets[group]!; edge < graph.incomingOffsets[group + 1]!; edge++) {
      const parent = clusterGroups[graph.incomingClusters[edge]!]!;
      if (marks[parent] === stamp) continue;
      marks[parent] = stamp;
      parentOffsets[group + 1] = parentOffsets[group + 1]! + 1;
      childOffsets[parent + 1] = childOffsets[parent + 1]! + 1;
    }
  }
  for (let group = 0; group < graph.groupCount; group++) {
    parentOffsets[group + 1] = parentOffsets[group + 1]! + parentOffsets[group]!;
    childOffsets[group + 1] = childOffsets[group + 1]! + childOffsets[group]!;
  }
  const parents = new Uint32Array(parentOffsets[graph.groupCount]!);
  const children = new Uint32Array(parents.length),
    cursors = childOffsets.slice();
  marks.fill(0);
  for (let group = 0; group < graph.groupCount; group++) {
    const stamp = group + 1;
    let write = parentOffsets[group]!;
    for (let edge = graph.incomingOffsets[group]!; edge < graph.incomingOffsets[group + 1]!; edge++) {
      const parent = clusterGroups[graph.incomingClusters[edge]!]!;
      if (marks[parent] === stamp) continue;
      marks[parent] = stamp;
      parents[write++] = parent;
      children[cursors[parent]!] = group;
      cursors[parent] = cursors[parent]! + 1;
    }
  }
  const result = {
    parentOffsets,
    parents,
    childOffsets,
    children,
    pages,
    roots,
    byteLength:
      parentOffsets.byteLength +
      parents.byteLength +
      childOffsets.byteLength +
      children.byteLength +
      pages.byteLength +
      roots.byteLength
  };
  topologies.set(descriptor, result);
  return result;
}

export function importGeometryGroupTopology(
  descriptor: GeometryProductDescriptorV1,
  graph: GeometryGroupTopology
): void {
  topologies.set(descriptor, graph);
}

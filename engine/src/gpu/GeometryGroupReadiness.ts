import {
  geometryGroupTopology,
  type GeometryGroupTopology
} from "../assets/geometry-product/GeometryGroupTopology.js";
import {
  decodeGeometryProductPageRecordV1,
  type GeometryProductDescriptorV1
} from "../assets/geometry-product/GeometryProductV1.js";
import { GeometryTraversalBounds } from "../assets/geometry-product/GeometryTraversalBounds.js";

/** Runtime-only bit in the GPU group directory. Immutable product flags and
 * identities never include it. Query physical residency does not imply it. */
export const GEOMETRY_GROUP_EFFECTIVE = 0x100;

export interface GeometryGroupReadinessPlan {
  readonly changed: ReadonlyMap<number, boolean>;
  activate(): void;
  commit(): void;
  rollback(): void;
}

export function geometryGroupReadinessBytes(descriptor: GeometryProductDescriptorV1): number {
  const graph = geometryGroupTopology(descriptor);
  return graph.byteLength + graph.pages.length + descriptor.hierarchyNodes.byteLength / 48 * 20 +
    Math.ceil(descriptor.hierarchyNodes.byteLength / 48 / 32) * 4 +
    descriptor.groupDirectory.byteLength / 16 * 14 + descriptor.assetRecords.byteLength / 128 * 8;
}

/** Device-local physical/effective state; revocation is leaf-first. */
export class GeometryGroupReadiness {
  readonly effective: Uint8Array;
  readonly traversal: GeometryTraversalBounds;
  private readonly topology: GeometryGroupTopology;
  private readonly physical = new Set<number>();

  constructor(private readonly descriptor: GeometryProductDescriptorV1) {
    this.topology = geometryGroupTopology(descriptor);
    this.effective = new Uint8Array(this.topology.pages.length);
    this.traversal = new GeometryTraversalBounds(descriptor);
  }

  /** Ancestor pages needed before these pages can participate in render cuts. */
  ancestorPages(pageId: number, includeResident = false): readonly number[] {
    const result = new Set<number>(),
      seen = new Set<number>(),
      stack: number[] = [];
    const page = decodeGeometryProductPageRecordV1(this.descriptor, pageId);
    for (let group = page.firstGroup; group < page.firstGroup + page.groupCount; group++) stack.push(group);
    while (stack.length) {
      const group = stack.pop()!;
      if (seen.has(group)) continue;
      seen.add(group);
      for (
        let edge = this.topology.parentOffsets[group]!;
        edge < this.topology.parentOffsets[group + 1]!;
        edge++
      ) {
        const parent = this.topology.parents[edge]!;
        const page = this.topology.pages[parent]!;
        if (page !== pageId && (includeResident || !this.physical.has(page))) result.add(page);
        if (!this.effective[parent]) stack.push(parent);
      }
    }
    return [...result];
  }

  /**
   * Pages holding finer groups below this page's groups, breadth first over
   * at most `depth` levels, excluding physically resident pages and the page
   * itself. Used only for predictive prefetch; at most `limit` pages.
   */
  descendantPages(pageId: number, depth: number, limit: number): readonly number[] {
    const result: number[] = [];
    if (depth < 1 || limit < 1) {
      return result;
    }
    const seenPages = new Set<number>([pageId]);
    const seenGroups = new Set<number>();
    const page = decodeGeometryProductPageRecordV1(this.descriptor, pageId);
    let frontier: number[] = [];
    for (let group = page.firstGroup; group < page.firstGroup + page.groupCount; group++) {
      frontier.push(group);
    }
    for (let level = 0; level < depth && frontier.length > 0; level++) {
      const next: number[] = [];
      for (const group of frontier) {
        for (
          let edge = this.topology.childOffsets[group]!;
          edge < this.topology.childOffsets[group + 1]!;
          edge++
        ) {
          const child = this.topology.children[edge]!;
          if (seenGroups.has(child)) {
            continue;
          }
          seenGroups.add(child);
          next.push(child);
          const childPage = this.topology.pages[child]!;
          if (seenPages.has(childPage)) {
            continue;
          }
          seenPages.add(childPage);
          if (!this.physical.has(childPage)) {
            result.push(childPage);
            if (result.length >= limit) {
              return result;
            }
          }
        }
      }
      frontier = next;
    }
    return result;
  }

  canRetire(pageId: number, retiring: ReadonlySet<number> = new Set()): boolean {
    const page = decodeGeometryProductPageRecordV1(this.descriptor, pageId);
    for (let group = page.firstGroup; group < page.firstGroup + page.groupCount; group++) {
      if (!this.effective[group]) continue;
      if (this.topology.roots[group]) return false;
      for (
        let edge = this.topology.childOffsets[group]!;
        edge < this.topology.childOffsets[group + 1]!;
        edge++
      ) {
        const child = this.topology.children[edge]!;
        if (
          this.effective[child] &&
          this.topology.pages[child] !== pageId &&
          !retiring.has(this.topology.pages[child]!)
        )
          return false;
      }
    }
    return true;
  }

  plan(
    mapped: readonly number[],
    retired: readonly number[],
    inactive?: (page: number) => boolean
  ): GeometryGroupReadinessPlan {
    const adds = new Set(mapped),
      removes = new Set(retired),
      changed = new Map<number, boolean>();
    const physical = (page: number) => !removes.has(page) && (adds.has(page) || this.physical.has(page));
    const effective = (group: number) => changed.get(group) ?? this.effective[group] !== 0;
    for (const page of retired) {
      if (!inactive?.(page) && !this.canRetire(page, removes))
        throw new Error("Geometry ancestor page still has live dependents");
      const record = decodeGeometryProductPageRecordV1(this.descriptor, page);
      for (let group = record.firstGroup; group < record.firstGroup + record.groupCount; group++) {
        const invalid = [group];
        for (let at = 0; at < invalid.length; at++) {
          const value = invalid[at]!;
          if (!effective(value)) continue;
          changed.set(value, false);
          for (
            let edge = this.topology.childOffsets[value]!;
            edge < this.topology.childOffsets[value + 1]!;
            edge++
          ) {
            invalid.push(this.topology.children[edge]!);
          }
        }
      }
    }
    const queue: number[] = [];
    for (const page of mapped) {
      const record = decodeGeometryProductPageRecordV1(this.descriptor, page);
      for (let group = record.firstGroup; group < record.firstGroup + record.groupCount; group++)
        queue.push(group);
    }
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const group = queue[cursor]!;
      if (effective(group) || !physical(this.topology.pages[group]!)) continue;
      let parentsReady = true;
      for (
        let edge = this.topology.parentOffsets[group]!;
        edge < this.topology.parentOffsets[group + 1]!;
        edge++
      ) {
        if (!effective(this.topology.parents[edge]!)) {
          parentsReady = false;
          break;
        }
      }
      if (!parentsReady) continue;
      changed.set(group, true);
      for (
        let edge = this.topology.childOffsets[group]!;
        edge < this.topology.childOffsets[group + 1]!;
        edge++
      ) {
        queue.push(this.topology.children[edge]!);
      }
    }
    const previous = new Map<number, boolean>();
    for (const group of changed.keys()) previous.set(group, this.effective[group] !== 0);
    let settled = false, activated = false;
    const activate = () => {
      if (settled) throw new Error("Geometry readiness transaction already settled");
      if (!activated) { activated = true; this.traversal.update(changed); }
    };
    return {
      changed,
      activate,
      rollback: () => {
        if (!settled) { settled = true; if (activated) this.traversal.update(previous); }
      },
      commit: () => {
        activate();
        settled = true;
        for (const page of mapped) this.physical.add(page);
        for (const page of retired) this.physical.delete(page);
        for (const [group, ready] of changed) this.effective[group] = Number(ready);
      }
    };
  }

  directory(): Uint8Array<ArrayBuffer> {
    const bytes = new Uint8Array(this.descriptor.groupDirectory);
    const view = new DataView(bytes.buffer);
    for (let group = 0; group < this.effective.length; group++) {
      if (this.effective[group])
        view.setUint32(
          group * 16 + 12,
          view.getUint32(group * 16 + 12, true) | GEOMETRY_GROUP_EFFECTIVE,
          true
        );
    }
    return bytes;
  }
}

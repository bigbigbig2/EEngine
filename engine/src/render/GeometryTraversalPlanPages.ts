import type { GeometryTraversalAsset } from "../assets/geometry-product/GeometryControlIndex.js";
import {
  geometryTraversalPlan,
  GeometryTraversalSeedStorage,
  type GeometryTraversalPlan,
  type GeometryTraversalPlanInput,
  type GeometryTraversalBatch
} from "./GeometryTraversalPlan.js";

interface PlanPage {
  readonly begin: number;
  readonly end: number;
  readonly storage: GeometryTraversalSeedStorage;
  plan?: GeometryTraversalPlan;
  offset: number;
  words: number;
  dirty: boolean;
}

/** CPU-owned page layout of the root-seed planner. Pages partition instances.
 * Seeds depend only on admitted instances and their role, never on residency
 * or the camera (review 10.20), so a page rebuilds only when invalidated.
 * Gaps in reserved seed storage are excluded by explicit batch first/count. */
export class GeometryTraversalPlanPages {
  readonly pages: PlanPage[] = [];
  readonly assets: readonly GeometryTraversalAsset[];
  readonly bounds: readonly GeometryTraversalAsset[];
  readonly uploads: PlanPage[] = [];
  batches: readonly GeometryTraversalBatch[] = [];
  seedWords = 0;
  nodeBound = 0;
  clusterBound = 0;
  layoutChanged = false;

  constructor(
    private readonly inputs: readonly GeometryTraversalPlanInput[],
    private readonly capacity: number,
    private readonly nodeCapacity: number,
    private readonly pageInstances = 65536
  ) {
    if (!Number.isSafeInteger(pageInstances) || pageInstances < 1) {
      throw new RangeError("Traversal page size must be a positive integer");
    }
    const assets = new Set<GeometryTraversalAsset>();
    const bounds = new Map<GeometryTraversalAsset["bounds"], GeometryTraversalAsset>();
    for (let begin = 0; begin < inputs.length; begin += pageInstances) {
      const index = this.pages.length;
      const end = Math.min(inputs.length, begin + pageInstances);
      this.pages.push({ begin, end, storage: new GeometryTraversalSeedStorage(), offset: 0, words: 0, dirty: true });
      for (let inputIndex = begin; inputIndex < end; inputIndex++) {
        const asset = inputs[inputIndex]!.asset;
        assets.add(asset);
        bounds.set(asset.bounds, asset);
      }
    }
    this.assets = [...assets];
    this.bounds = [...bounds.values()];
  }

  invalidateInput(index: number): void {
    this.pages[Math.floor(index / this.pageInstances)]!.dirty = true;
  }

  invalidateAll(): void {
    for (const page of this.pages) {
      page.dirty = true;
    }
  }

  private *members(page: PlanPage): IterableIterator<GeometryTraversalPlanInput> {
    for (let index = page.begin; index < page.end; index++) {
      yield this.inputs[index]!;
    }
  }

  /** All changed pages are rebuilt before publishing any new plan metadata.
   * The caller invalidates all pages on abort before another frame consumes it. */
  update(): boolean {
    this.uploads.length = 0;
    this.layoutChanged = false;
    for (const page of this.pages) {
      if (!page.dirty) {
        continue;
      }
      page.plan = geometryTraversalPlan(this.members(page), this.capacity, this.nodeCapacity, page.storage);
      if (page.plan.seeds.length > page.words) {
        page.words = page.plan.seeds.length;
        this.layoutChanged = true;
      }
      this.uploads.push(page);
    }
    if (!this.uploads.length) {
      return false;
    }
    const batches: GeometryTraversalBatch[] = [];
    let words = 0;
    let nodes = 0;
    let clusters = 0;
    let visits = 0;
    for (const page of this.pages) {
      page.offset = words;
      words += page.words;
      const plan = page.plan!;
      nodes += plan.nodeBound;
      clusters += plan.clusterBound;
      visits += plan.visitBound;
      for (const batch of plan.batches) {
        const first = page.offset / 4 + batch.first;
        const previous = batches.at(-1);
        // Adjacent pages merge while all three static queue bounds still fit.
        if (previous && previous.first + previous.count === first &&
            previous.nodeBound + batch.nodeBound <= this.nodeCapacity &&
            previous.groupBound + batch.groupBound <= this.nodeCapacity &&
            previous.upperBound + batch.upperBound <= this.capacity) {
          batches[batches.length - 1] = {
            first: previous.first,
            count: previous.count + batch.count,
            upperBound: previous.upperBound + batch.upperBound,
            nodeBound: previous.nodeBound + batch.nodeBound,
            groupBound: previous.groupBound + batch.groupBound,
            maxDepth: Math.max(previous.maxDepth, batch.maxDepth),
            visitBound: (previous.visitBound ?? 0) + (batch.visitBound ?? 0),
            nonRootVisitBound:
              (previous.nonRootVisitBound ?? previous.visitBound ?? 0) +
              (batch.nonRootVisitBound ?? batch.visitBound ?? 0),
            maxRoots: Math.max(previous.maxRoots ?? 0, batch.maxRoots ?? 0)
          };
        } else {
          batches.push({ ...batch, first });
        }
      }
    }
    if (clusters > 0xffffffff || visits * 2 > 0xffffffff) {
      throw new RangeError("Geometry frame certificate exceeds complete u32 cluster/traversal counters");
    }
    this.seedWords = words;
    this.batches = batches;
    this.nodeBound = nodes;
    this.clusterBound = clusters;
    if (this.layoutChanged) {
      this.uploads.length = 0;
      this.uploads.push(...this.pages);
    }
    for (const page of this.pages) {
      page.dirty = false;
    }
    return true;
  }
}

import type {
  AssetReleaseCellEntry,
  AssetReleaseScene
} from "../../../engine/src/loaders/loadAssetRelease.ts";
import type { PerspectiveCamera, Renderer, Scene } from "../../../engine/src/index.ts";

export interface StreamIndex {
  schema: "zorah-stream-index-v1";
  releaseId: string;
  packageBytes: number;
  sourceTriangles: number;
  placements: number;
  cells: AssetReleaseCellEntry[];
  models: { geometry: string; metadataBytes: number; bounds: number[]; triangles: number }[];
  parts: { cell: number; block: number; model: number; count: number; bounds: number[] }[];
}

export const STREAMING_SETTINGS = Object.freeze({
  prefetchDistance: 32,
  retainDistance: 128,
  retainMilliseconds: 10000,
  // Leave one GiB of the loader ceiling for admission/retirement overlap.
  metadataTargetBytes: 3 * 1024 ** 3,
  maxBatchBlocks: 32,
  batchMetadataBytes: 32 * 1024 ** 2,
  planningIntervalMs: 250
});

/** Complete visibility is mandatory. Spare CPU metadata admits nearby prefetch
 * and recent residents; distance never removes an in-frustum block. */
export function planWorkingSet(
  index: StreamIndex,
  camera: PerspectiveCamera,
  active: ReadonlySet<number>,
  lastNeeded: ReadonlyMap<number, number> = new Map(),
  now = performance.now()
) {
  const candidates: { id: number; rank: number; score: number }[] = [];
  let visibleBlocks = 0;
  for (let id = 0; id < index.parts.length; id++) {
    const bounds = index.parts[id]!.bounds;
    let visible = true;
    for (let plane = 0; plane < 6; plane++) {
      const at = plane * 4;
      const x = camera.frustum[at]!,
        y = camera.frustum[at + 1]!,
        z = camera.frustum[at + 2]!;
      if (
        x * bounds[x >= 0 ? 3 : 0]! +
          y * bounds[y >= 0 ? 4 : 1]! +
          z * bounds[z >= 0 ? 5 : 2]! +
          camera.frustum[at + 3]! <
        0
      ) {
        visible = false;
        break;
      }
    }
    const p = camera.position;
    const distance = Math.hypot(
      Math.max(bounds[0]! - p.x, 0, p.x - bounds[3]!),
      Math.max(bounds[1]! - p.y, 0, p.y - bounds[4]!),
      Math.max(bounds[2]! - p.z, 0, p.z - bounds[5]!)
    );
    const radius =
      Math.hypot(bounds[3]! - bounds[0]!, bounds[4]! - bounds[1]!, bounds[5]! - bounds[2]!) * 0.5;
    const nearby = distance <= STREAMING_SETTINGS.prefetchDistance;
    const recent =
      active.has(id) &&
      distance <= STREAMING_SETTINGS.retainDistance &&
      now - (lastNeeded.get(id) ?? -Infinity) < STREAMING_SETTINGS.retainMilliseconds;
    if (visible) {
      visibleBlocks++;
    }
    if (visible || nearby || recent) {
      candidates.push({ id, rank: visible ? 0 : nearby ? 1 : 2, score: radius / Math.max(1, distance) });
    }
  }
  candidates.sort((a, b) => a.rank - b.rank || b.score - a.score || a.id - b.id);
  const desired = new Set<number>();
  const needed = new Set<number>();
  const visibleIds = new Set<number>();
  const geometries = new Set<string>();
  let metadataBytes = 0;
  for (const candidate of candidates) {
    const model = index.models[index.parts[candidate.id]!.model]!;
    const charge = geometries.has(model.geometry) ? 0 : model.metadataBytes * 6;
    if (candidate.rank !== 0 && metadataBytes + charge > STREAMING_SETTINGS.metadataTargetBytes) {
      continue;
    }
    desired.add(candidate.id);
    geometries.add(model.geometry);
    metadataBytes += charge;
    if (candidate.rank < 2) {
      needed.add(candidate.id);
    }
    if (candidate.rank === 0) {
      visibleIds.add(candidate.id);
    }
  }
  return {
    desired,
    needed,
    visibleIds,
    visibleBlocks,
    deferredBlocks: index.parts.length - desired.size,
    metadataBytes
  };
}

/** IO frontiers attach atomically; exactly one publication is in flight. New
 * plans are consulted after every frontier, rather than iterating an old Set. */
export class ZorahStreaming {
  readonly active = new Set<number>();
  readonly visited = new Set<number>();
  private readonly groups = new Map<string, number[]>();
  private readonly lastNeeded = new Map<number, number>();
  private desired = new Set<number>();
  private visibleIds = new Set<number>();
  private controller: AbortController | undefined;
  private loadingIds: number[] = [];
  private work: Promise<void> | undefined;
  private closed = false;
  private generation = 0;
  paused = false;
  failure: string | null = null;
  deferred = 0;
  visible = 0;
  metadataBytes = 0;
  loadingBlock: number | null = null;
  mutations = 0;
  preparing = false;
  lastPreparationMs = 0;
  lastActivationMs = 0;

  constructor(
    readonly index: StreamIndex,
    readonly source: AssetReleaseScene,
    private readonly scene: Scene,
    private readonly renderer: Renderer
  ) {}

  update(camera: PerspectiveCamera): void {
    if (this.closed || this.paused || this.failure) {
      return;
    }
    const now = performance.now();
    const plan = planWorkingSet(this.index, camera, this.active, this.lastNeeded, now);
    this.deferred = plan.deferredBlocks;
    this.visible = plan.visibleBlocks;
    this.metadataBytes = plan.metadataBytes;
    this.desired = plan.desired;
    this.visibleIds = plan.visibleIds;
    for (const id of plan.needed) {
      this.lastNeeded.set(id, now);
    }
    if (this.loadingIds.length && this.loadingIds.every((id) => !this.desired.has(id))) {
      this.controller?.abort();
    }
    this.startWork();
  }

  private needsWork(): boolean {
    return (
      [...this.desired].some((id) => !this.active.has(id)) ||
      [...this.groups.values()].some((ids) => ids.some((id) => !this.desired.has(id)))
    );
  }

  private startWork(): void {
    if (this.work || this.closed || this.paused || this.failure || !this.needsWork()) {
      return;
    }
    this.work = this.reconcile()
      .catch((error) => {
        if (!this.closed) {
          this.failure = error instanceof Error ? error.message : String(error);
        }
      })
      .finally(() => {
        this.work = undefined;
        if (!this.closed && !this.failure && !this.paused && this.needsWork()) {
          this.startWork();
        }
      });
  }

  private async publish(): Promise<void> {
    this.preparing = true;
    const at = performance.now();
    try {
      await this.renderer.prepare(this.scene);
    } finally {
      this.lastPreparationMs = performance.now() - at;
      this.preparing = false;
    }
  }

  private async reconcile(): Promise<void> {
    const epoch = this.generation;
    while (!this.closed && !this.paused && epoch === this.generation) {
      let removed = false;
      for (const [key, ids] of this.groups) {
        const expired = ids.filter((id) => !this.desired.has(id));
        if (!expired.length) {
          continue;
        }
        this.source.deactivateCellBlocks(
          key,
          expired.map((id) => this.index.parts[id]!.block)
        );
        const retained = ids.filter((id) => this.desired.has(id));
        if (retained.length) {
          this.groups.set(key, retained);
        } else {
          this.groups.delete(key);
        }
        for (const id of expired) {
          this.active.delete(id);
          this.lastNeeded.delete(id);
        }
        removed = true;
        this.mutations += expired.length;
      }
      if (removed) {
        // Reclaim old metadata through its existing reader fence before admission.
        await this.publish();
      }
      if (this.closed || this.paused || epoch !== this.generation) {
        return;
      }
      const first = [...this.desired].find((id) => !this.active.has(id));
      if (first === undefined) {
        return;
      }
      const cell = this.index.parts[first]!.cell;
      const visibleBatch = this.visibleIds.has(first);
      const ids: number[] = [];
      const geometries = new Set<string>();
      let metadataBytes = 0;
      for (const id of this.desired) {
        const part = this.index.parts[id]!;
        if (this.active.has(id) || part.cell !== cell || this.visibleIds.has(id) !== visibleBatch) {
          continue;
        }
        const model = this.index.models[part.model]!;
        const bytes = geometries.has(model.geometry) ? 0 : model.metadataBytes;
        if (ids.length && metadataBytes + bytes > STREAMING_SETTINGS.batchMetadataBytes) {
          continue;
        }
        ids.push(id);
        geometries.add(model.geometry);
        metadataBytes += bytes;
        if (ids.length === STREAMING_SETTINGS.maxBatchBlocks) {
          break;
        }
      }
      this.controller = new AbortController();
      this.loadingIds = ids;
      this.loadingBlock = first;
      const at = performance.now();
      try {
        const key = await this.source.activateCellBlocks(
          this.index.cells[cell]!,
          ids.map((id) => this.index.parts[id]!.block),
          this.scene,
          this.controller.signal
        );
        this.groups.set(key, ids);
        for (const id of ids) {
          this.active.add(id);
          this.visited.add(id);
        }
        this.mutations += ids.length;
        this.lastActivationMs = performance.now() - at;
      } catch (error) {
        if (!this.controller.signal.aborted) {
          throw error;
        }
      } finally {
        this.loadingBlock = null;
        this.loadingIds = [];
      }
      // A new frontier cannot invalidate the candidate currently preparing.
      await this.publish();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  pause(): void {
    this.paused = true;
    this.controller?.abort();
  }

  resume(): void {
    this.paused = false;
    this.startWork();
  }

  async clear(): Promise<void> {
    this.pause();
    this.generation++;
    await this.work;
    for (const key of this.groups.keys()) {
      this.source.deactivateCell(key);
    }
    this.groups.clear();
    this.active.clear();
    this.desired.clear();
    this.visibleIds.clear();
    this.lastNeeded.clear();
    this.failure = null;
    await this.publish();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.pause();
    this.generation++;
    await this.work;
    for (const key of this.groups.keys()) {
      this.source.deactivateCell(key);
    }
    this.groups.clear();
    this.active.clear();
    await this.renderer.releaseScene(this.scene);
    await this.source.close();
  }
}

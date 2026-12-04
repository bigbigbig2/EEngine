import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../gpu/GeometryPageStreamingRuntime.js";
import { geometryQueryCut, type GeometryQueryCut } from "../../gpu/GeometryQueryCut.js";
import { GeometryQueryInstanceSnapshot } from "../../gpu/GeometryQueryInstanceSnapshot.js";
import { GeometryQueryTransforms } from "../../gpu/GeometryQueryTransforms.js";
import { GeometryQueryWorkingSet } from "../../gpu/GeometryQueryWorkingSet.js";
import type { GpuScene, InstanceSetHandle } from "../../gpu/GpuScene.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GeometryQueryGeometryLease, VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import { GiSceneQuery, type GiSceneQueryDomain } from "./GiSceneQuery.js";

/** Domain box: half extent around the camera and the inner box that keeps it. */
export interface GiLeaseWindow {
  readonly center: readonly [number, number, number];
  readonly half: number;
}

/** One complete, current scene query generation (approved B1 production, option 2). */
export interface GiSceneGeneration {
  readonly serial: number;
  readonly tier: "coarse" | "fine";
  readonly domain: GiSceneQueryDomain;
  readonly source: GeometryQueryInstanceSnapshot;
  readonly transforms: GeometryQueryTransforms;
  readonly query: GiSceneQuery;
  readonly leases: readonly GeometryQueryGeometryLease[];
}

interface Pending {
  readonly tier: "coarse" | "fine";
  readonly window: GiLeaseWindow;
  readonly source: GeometryQueryInstanceSnapshot;
  sets: readonly { product: VirtualGeometryResidency; set: GeometryQueryWorkingSet }[];
  readonly cuts: (GeometryQueryCut | undefined)[];
  building: boolean;
}

export const GI_LEASE_MAX_BYTES_PERFORMANCE = 64 * 1024 * 1024;
export const GI_LEASE_MAX_BYTES_QUALITY = 128 * 1024 * 1024;
const QUERY_BYTES = 48 * 1024 * 1024;
/** Object-space coverage error admitted for assets outside the clipmap domain (far tier). */
const FAR_ERROR = 0.25;

/**
 * Clipmap-domain geometry leases for the B1 World field. Per Product a GPU working set
 * reduces the instances overlapping the lease domain to a per-asset demand; the delayed
 * cut is requested from the shared streaming owner. Once every page of every cut is
 * resident, the leases are retained and a new GiSceneQuery is built off the frame; the
 * owner publishes it as the next generation. Rays leaving the domain are Unknown.
 * The previous generation is released after the fence of its last consumer frame.
 */
export class GiSceneLease {
  private current: GiSceneGeneration | null = null;
  private pending: Pending | null = null;
  private serial = 0;
  private stopped = false;
  private failure: unknown;
  private readonly retiring = new Set<Promise<void>>();

  constructor(
    private readonly device: GPUDevice,
    private readonly scene: GpuScene,
    private readonly accounting: ResourceAccounting | undefined,
    private readonly streaming: () => GeometryPageStreamingRuntimeV1 | undefined
  ) {}

  get generation(): GiSceneGeneration | null {
    return this.current;
  }

  get error(): unknown {
    return this.failure;
  }

  /** Whether `window` stays inside the current domain's inner half (hysteresis). */
  private contains(window: GiLeaseWindow): boolean {
    const domain = this.current?.domain ?? this.pending?.window;
    if (domain === undefined) return false;
    const box = "low" in domain ? domain : null;
    if (box === null) return false;
    for (let axis = 0; axis < 3; axis++) {
      const center = (box.low[axis]! + box.high[axis]!) / 2;
      const half = (box.high[axis]! - box.low[axis]!) / 2;
      if (Math.abs(window.center[axis]! - center) > half - window.half) return false;
    }
    return true;
  }

  /**
   * Per frame on the primary View's command: start a new generation when the camera
   * leaves the inner box or the instance world changed, encode the working-set demand,
   * consume completed demand and, once resident, build the next query off the frame.
   */
  frame(command: GPUCommandContext, frameIndex: number, input: {
    readonly world: InstanceSetHandle;
    readonly products: readonly VirtualGeometryResidency[];
    readonly window: GiLeaseWindow;
    /** A prepared transaction joins this command's submission and may mutate GpuScene in its
     * pre-finish work, after this frame encoded: a capture here would be stale at finish. */
    readonly trailingTransactions: boolean;
    /** When true (G3a non-structural patch), attempt in-place snapshot/transform refresh instead of lease rebuild. */
    readonly allowInPlaceRefresh?: boolean;
  }): void {
    if (this.stopped) return;
    if (this.failure !== undefined) {
      const error = this.failure;
      this.failure = undefined;
      throw error;
    }
    // Another command's uncommitted GpuScene mutation: nothing can be captured this frame.
    if (!this.scene.queryBindingsReadable(command)) return;
    let stale = this.current !== null && !this.current.source.isCurrent(command);
    const outside = this.current === null || !this.contains(input.window);
    if (
      stale &&
      !outside &&
      input.allowInPlaceRefresh === true &&
      !input.trailingTransactions &&
      this.current !== null &&
      this.current.source.refreshInPlace(command)
    ) {
      this.current.transforms.refresh(command);
      this.current.query.invalidateTopLevel();
      stale = false;
    }
    const needsFineUpgrade = this.current !== null && this.current.tier === "coarse";
    if ((stale || outside || needsFineUpgrade) && this.pending === null && input.products.length > 0) {
      // A trailing transaction may still mutate GpuScene before this command finishes; the
      // capture would then fail its own currentness guard. Drop this frame's demand and
      // capture on the next frame, after the transaction committed.
      if (!input.trailingTransactions) {
        // Cold-start progressive readiness: build Gen 1 immediately from already-resident
        // coarse pages so GI lights up right away, then seamlessly upgrade to the exact
        // fine clipmap cut in the background while Gen 1 stays live.
        const tier: "coarse" | "fine" = this.current === null ? "coarse" : "fine";
        this.begin(command, input, tier);
      }
      return;
    }
    const pending = this.pending;
    if (pending === null || pending.building) return;
    if (!pending.source.isCurrent(command)) {
      this.abandon(pending);
      return;
    }
    for (const { set } of pending.sets) set.encode(command, frameIndex);
    const streaming = this.streaming();
    void Promise.all(pending.sets.map(async ({ set }, index) => {
      const cut = await set.consumeCompleted(frameIndex - 2, streaming);
      if (cut !== undefined) pending.cuts[index] = cut;
    })).then(() => this.tryBuild(pending), (error) => { this.failure = error; });
  }

  private begin(
    command: GPUCommandContext,
    input: Parameters<GiSceneLease["frame"]>[2],
    tier: "coarse" | "fine"
  ): void {
    const { center, half } = input.window;
    const extent = half * 1.5;
    const window = { center, half: extent };
    // The frame's own field patch may hold GpuScene's pending mutation (encoded before GI);
    // the snapshot then captures that candidate inside this same command.
    const mutation = this.scene.queryBindingsReadable() ? undefined : command;
    const source = new GeometryQueryInstanceSnapshot(this.device, this.scene, input.world, this.accounting, mutation);
    source.encode(command);
    const pending: Pending = { tier, window, source, sets: [], cuts: input.products.map(() => undefined), building: true };
    this.pending = pending;
    const domain = { min: [center[0] - extent, center[1] - extent, center[2] - extent] as [number, number, number],
      max: [center[0] + extent, center[1] + extent, center[2] + extent] as [number, number, number] };
    void Promise.all(input.products.map(async (product) => ({ product, set: await GeometryQueryWorkingSet.create(
      this.device, source, product, { domain, voxelSize: half / 8, errorFraction: 0, receiver: [...center] as [number, number, number],
        angularFootprint: 0, maximumBytes: 64 * 1024 * 1024,
        // Two-tier lease (B1 production): Gen 1 ("coarse") uses coarse coverage-error cuts
        // so cold-start GI lights up immediately from resident coarse geometry; Gen 2 ("fine")
        // upgrades assets inside the clipmap domain to exact finest pages seamlessly.
        selectCut: (descriptor, demands) => geometryQueryCut(descriptor, demands.map((demand) =>
          ({ active: true, domain: null, maximumError: tier === "coarse" ? FAR_ERROR : (demand.active ? 0 : FAR_ERROR) })), "coverage-error") }) }))).then((sets) => {
      if (this.pending !== pending || this.stopped) {
        for (const { set } of sets) set.retire();
        return;
      }
      pending.sets = sets;
      pending.building = false;
    }, (error) => { this.failure = error; });
  }

  private tryBuild(pending: Pending): void {
    if (this.pending !== pending || pending.building || this.stopped) return;
    const cuts = pending.cuts;
    if (cuts.some((cut) => cut === undefined)) return;
    const ready = pending.sets.every(({ product }, index) => cuts[index]!.pages.every((page) =>
      product.queryPageReady(page) && product.pageLocation(page) !== undefined));
    if (!ready) return;
    pending.building = true;
    const leases = pending.sets.map(({ product }, index) => product.retainQueryGeometry(undefined, undefined, cuts[index]!));
    const extent = pending.window.half;
    const center = pending.window.center;
    const domain: GiSceneQueryDomain = { low: [center[0] - extent, center[1] - extent, center[2] - extent],
      high: [center[0] + extent, center[1] + extent, center[2] + extent] };
    void (async () => {
      const transforms = await GeometryQueryTransforms.create(this.device, pending.source, this.accounting);
      const query = await GiSceneQuery.create(this.device, { sourceSnapshot: pending.source.sourceSnapshot,
        count: pending.source.count, records: transforms.records, bounds: transforms.bounds }, leases, QUERY_BYTES,
        // Two-tier lease covers every asset: no domain-exit Unknown (the far tier is present).
        undefined, this.accounting, true, false, undefined);
      if (this.pending !== pending || this.stopped) {
        await query.retire();
        transforms.destroy();
        for (const lease of leases) lease.release();
        return;
      }
      const previous = this.current;
      this.current = Object.freeze({ serial: ++this.serial, tier: pending.tier, domain, source: pending.source, transforms, query, leases });
      this.pending = null;
      for (const { set } of pending.sets) set.retire();
      // The previous generation may still be read by an in-flight frame.
      if (previous !== null) this.release(previous, this.lastFence);
    })().catch((error) => {
      for (const lease of leases) lease.release();
      this.failure = error;
    });
  }

  private abandon(pending: Pending): void {
    this.pending = null;
    for (const { set } of pending.sets) set.retire();
    pending.source.destroy();
  }

  /** The generation is released once the last frame that may read it completes. */
  private release(generation: GiSceneGeneration, fence: Promise<void>): void {
    const done = fence.catch(() => undefined).then(async () => {
      await generation.query.retire();
      generation.transforms.destroy();
      for (const lease of generation.leases) lease.release();
      generation.source.destroy();
    });
    this.retiring.add(done);
    void done.finally(() => this.retiring.delete(done));
  }

  /** Marks the current generation as read by `command`, so it outlives this frame. */
  observe(command: GPUCommandContext): void {
    const generation = this.current;
    if (generation === null) return;
    command.observeSubmission({ submitted: (fence) => { this.lastFence = fence; }, aborted: () => {}, failed: () => {} });
  }

  private lastFence: Promise<void> = Promise.resolve();

  async retire(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pending !== null) this.abandon(this.pending);
    if (this.current !== null) this.release(this.current, this.lastFence);
    this.current = null;
    await Promise.all(this.retiring);
  }
}

import { geometryQueryIndex, geometryQueryClusterGroup } from "../../../assets/geometry-product/GeometryQueryProduct.js";
import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { GpuScene, InstanceSetHandle } from "../../../gpu/GpuScene.js";
import { GeometryQueryInstanceSnapshot } from "../../../gpu/GeometryQueryInstanceSnapshot.js";
import { GeometryQueryWorkingSet } from "../../../gpu/GeometryQueryWorkingSet.js";
import { geometryQueryCut, type GeometryQueryCut } from "../../../gpu/GeometryQueryCut.js";
import { geometryQueryDomain } from "../../../gpu/GeometryQueryDomain.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../../gpu/GeometryPageStreamingRuntime.js";
import type { VirtualGeometryResidency, GeometryQueryGeometryLease } from "../../../gpu/VirtualGeometryResidency.js";
import type { ResourceAccounting } from "../../../gpu/ResourceAccounting.js";
import { GiWorldDemand } from "./GiWorldDemand.js";
import { GiBrickPoolSnapshot } from "./GiBrickPool.js";
import { giV3Settings, type GiV3Settings } from "./GiV3Settings.js";

interface DemandEntry {
  readonly product: VirtualGeometryResidency;
  readonly working: GeometryQueryWorkingSet;
  readonly empty: GeometryQueryCut;
  cut: GeometryQueryCut;
  readySignature?: string;
  readyCut?: GeometryQueryCut;
  streaming?: GeometryPageStreamingRuntimeV1;
}

interface DemandCapture {
  readonly source: GeometryQueryInstanceSnapshot;
  readonly entries: readonly DemandEntry[];
  readonly viewRevision: number;
  readonly serial: number;
  encodedFrame: number;
  completedFrame: number;
  command: GPUCommandContext;
  fence: Promise<void> | null;
  retired: boolean;
  released: boolean;
}

export interface GiWorldFrame {
  readonly snapshot: GiBrickPoolSnapshot;
  readonly rebuilt: boolean;
}

/** Scene/device-scoped M1 owner. Never submits, reads current GPU results, or
 * publishes geometry/radiance validity. Stable frames reuse a captured source
 * assignment generation. The production GI owner switches only in M6. */
export class GiWorld {
  readonly demand: GiWorldDemand;
  readonly settings: GiV3Settings;
  private current: GiBrickPoolSnapshot | null = null;
  private capture: DemandCapture | null = null;
  private pending: GPUCommandContext | null = null;
  private preparing = false;
  private stopped = false;
  private serial = 0;
  private generation = 0;
  private submittedFrame = 0;
  private failure: unknown;
  private currentViews = -1;
  private readonly retired = new Set<GiBrickPoolSnapshot>();
  private readonly retiredCaptures = new Set<DemandCapture>();
  private readonly cutIdentities = new WeakMap<GeometryQueryCut, number>();
  private nextCutIdentity = 1;

  constructor(
    private readonly device: GPUDevice,
    readonly deviceEpoch: number,
    private readonly accounting?: ResourceAccounting,
    settings: Partial<GiV3Settings> = {}
  ) {
    this.settings = giV3Settings(settings);
    this.demand = new GiWorldDemand(this.settings);
    void device.lost.then(() => this.retire());
  }

  setView(view: object, camera: readonly [number, number, number]): void {
    this.assertLive();
    if (this.preparing || this.pending !== null) { throw new Error("GI View demand changes require a frame boundary"); }
    this.demand.setView(view, camera);
  }

  releaseView(view: object): void {
    if (this.preparing || this.pending !== null) { throw new Error("GI View release requires a frame boundary"); }
    this.demand.releaseView(view);
    // Demand is invalidated now; old GPU snapshots remain pinned to consumers.
    this.releaseDemand();
  }

  private assertLive(command?: GPUCommandContext): void {
    if (this.stopped || command?.closed || (command !== undefined && command.device !== this.device)) {
      throw new Error("GI World is retired or its command is unavailable");
    }
    if (this.failure !== undefined) { throw this.failure; }
  }

  private releaseDemand(): void {
    const previous = this.capture;
    this.capture = null;
    this.serial++;
    if (previous !== null) {
      for (const entry of previous.entries) {
        entry.streaming?.withdrawQueryConsumer(entry.working);
        entry.working.retire();
      }
      previous.retired = true;
      this.retiredCaptures.add(previous);
      this.collectCapture(previous);
    }
  }

  private collectCapture(capture: DemandCapture): void {
    if (!capture.retired || capture.released || !capture.command.closed) { return; }
    capture.released = true;
    if (capture.fence !== null) {
      void capture.fence.then(() => {
        capture.source.destroy();
        this.retiredCaptures.delete(capture);
      }, () => {
        // Failed fence retains the source until device loss; never physical reuse.
      });
    } else {
      capture.source.destroy();
      this.retiredCaptures.delete(capture);
    }
  }

  private cutIdentity(cut: GeometryQueryCut): number {
    let identity = this.cutIdentities.get(cut);
    if (identity === undefined) {
      if (!Number.isSafeInteger(this.nextCutIdentity)) { throw new RangeError("GI cold cut identity exhausted"); }
      identity = this.nextCutIdentity++;
      this.cutIdentities.set(cut, identity);
    }
    return identity;
  }

  private retireSnapshot(snapshot: GiBrickPoolSnapshot | null): void {
    if (snapshot === null) { return; }
    this.retired.add(snapshot);
    void snapshot.retire().then(() => this.retired.delete(snapshot));
  }

  async prepare(input: {
    command: GPUCommandContext;
    scene: GpuScene;
    world: InstanceSetHandle;
    products: readonly VirtualGeometryResidency[];
    materialDirectory: GPUBuffer;
    materialRevision: number;
    /** Must retain the real material publication through the last use fence.
     * Directory alone does not own programs/textures or certify currentness. */
    retainMaterial: () => { readonly valid: boolean; isCurrent(command: GPUCommandContext): boolean; release(): void };
    streaming?: GeometryPageStreamingRuntimeV1;
  }): Promise<GiWorldFrame> {
    const { command } = input;
    this.assertLive(command);
    if (this.preparing || this.pending !== null) {
      throw new Error("GI World has an outstanding preparation or unsubmitted candidate");
    }
    if (!Number.isSafeInteger(input.materialRevision) || input.materialRevision < 0 || input.materialRevision >= 0xffffffff) {
      throw new RangeError("GI material revision must fit the captured u32 domain");
    }
    this.preparing = true;
    try {
      const logicalCapacity = this.settings.levels * this.settings.logicalBricksPerAxis ** 3;
      const bricks = this.demand.capture(logicalCapacity);
      const viewRevision = this.demand.version;
      let capture = this.capture;
      if (capture === null || !capture.source.isCurrent(command) || capture.viewRevision !== viewRevision ||
          capture.entries.length !== input.products.length ||
          input.products.some((product, i) => capture!.entries[i]!.product !== product)) {
        this.releaseDemand();
        const source = new GeometryQueryInstanceSnapshot(this.device, input.scene, input.world, this.accounting, command);
        const entries: DemandEntry[] = [];
        const serial = ++this.serial;
        try {
          // Empty View union still certifies an empty directory. Do not request
          // full-world geometry simply because no View remains.
          const domain = bricks.length === 0 ? undefined : geometryQueryDomain(bricks.map((brick) => brick.bounds), 0);
          for (const product of input.products) {
            const empty = geometryQueryCut(product.descriptor, Array.from({ length: product.descriptor.assetRecords.byteLength / 128 }, () => ({ active: false, domain: null, maximumError: 0 })));
            const working = await GeometryQueryWorkingSet.create(this.device, source, product, {
              ...(domain === undefined ? {} : { domain }), voxelSize: this.settings.baseVoxelSize,
              errorFraction: 0, receiver: [0, 0, 0], angularFootprint: 0,
              maximumBytes: this.settings.sourceReservationBytes
            });
            entries.push({ product, working, empty, cut: empty, streaming: input.streaming });
            this.assertLive(command);
          }
          capture = { source, entries, viewRevision, serial, encodedFrame: 0, completedFrame: 0,
            command, fence: null, retired: false, released: false };
          this.capture = capture;
          source.encode(command);
          const frame = this.submittedFrame + 1;
          capture.encodedFrame = frame;
          if (bricks.length > 0) {
            for (const entry of entries) { entry.working.encode(command, frame); }
          }
          const candidateCapture = capture;
          command.observeSubmission({
            submitted: (fence) => {
              candidateCapture.fence = fence;
              // Submission observers run after command.closed becomes true.
              this.collectCapture(candidateCapture);
              void fence.then(async () => {
                candidateCapture.completedFrame = frame;
                for (const entry of entries) {
                  if (this.stopped || this.capture !== candidateCapture) { return; }
                  const cut = await entry.working.consumeCompleted(frame + 1, input.streaming);
                  if (this.stopped || this.capture !== candidateCapture) {
                    input.streaming?.withdrawQueryConsumer(entry.working);
                    return;
                  }
                  if (cut !== undefined) { entry.cut = cut; }
                  if (entry.working.error !== undefined) { throw entry.working.error; }
                }
              }).catch((error) => {
                if (!this.stopped && this.capture === candidateCapture) { this.failure = error; }
              });
            },
            aborted: () => {
              if (this.capture === candidateCapture) { this.releaseDemand(); }
              this.collectCapture(candidateCapture);
            },
            failed: (error) => { this.failure = error; }
          });
        } catch (error) {
          if (this.capture?.serial === serial) { this.capture = null; }
          for (const entry of entries) { entry.working.retire(); }
          // If encoding already captured GPU copies, its command owns the
          // original reference until abort/submission, even on later prepare failure.
          if (capture?.serial === serial && capture.command === command) {
            capture.retired = true;
            this.retiredCaptures.add(capture);
            if (!command.closed) { command.abort(error); }
            this.collectCapture(capture);
          } else { source.destroy(); }
          throw error;
        }
      }
      this.assertLive(command);
      if (this.capture !== capture || capture === null || this.demand.version !== viewRevision) {
        throw new Error("GI View/source epoch changed during preparation");
      }
      if (bricks.length > 0 && capture.completedFrame > 0 &&
          capture.entries.some((entry) => entry.cut === entry.empty)) {
        for (const entry of capture.entries) {
          const cut = await entry.working.consumeCompleted(capture.completedFrame + 1, input.streaming);
          if (this.capture !== capture || this.stopped) {
            input.streaming?.withdrawQueryConsumer(entry.working);
            throw new Error("GI delayed demand capture retired");
          }
          if (cut !== undefined) { entry.cut = cut; }
        }
      }
      const missingCoverage: { identity: readonly number[]; min: readonly number[]; max: readonly number[] }[] = [];
      const cuts = capture.entries.map((entry) => {
        if (entry.streaming !== input.streaming) {
          entry.streaming?.withdrawQueryConsumer(entry.working);
          entry.streaming = input.streaming;
        }
        input.streaming?.requestQueryCut(entry.product, entry.cut, performance.now(), entry.working);
        if (entry.product.queryPagesAvailable(entry.cut.pages, command)) { return entry.cut; }
        // Retain every available selected cluster. Missing group bounds enter
        // the GPU certificate separately, so unrelated resident regions stay valid.
        const index = geometryQueryIndex(entry.product.descriptor);
        const clusters: number[] = [];
        const pages = new Set<number>();
        const missingGroups = new Set<number>();
        let primitiveCount = 0;
        for (const cluster of entry.cut.clusters) {
          const group = geometryQueryClusterGroup(index, cluster);
          const at = index.groups + group * 64;
          const page = index.view.getUint32(at, true);
          if (entry.product.queryPagesAvailable([page], command)) {
            clusters.push(cluster);
            pages.add(page);
            primitiveCount += index.view.getUint32(index.clusters + cluster * 8 + 4, true) & 65535;
          } else { missingGroups.add(group); }
        }
        for (const group of missingGroups) {
          const at = index.groups + group * 64;
          missingCoverage.push({ identity: [entry.product.productTableSlot, entry.product.productGeneration,
            entry.product.assetReferenceBegin + index.view.getUint32(at + 4, true), 0],
            min: [0, 1, 2].map((axis) => index.view.getFloat32(at + 32 + axis * 4, true)),
            max: [0, 1, 2].map((axis) => index.view.getFloat32(at + 44 + axis * 4, true)) });
        }
        const readySignature = clusters.join(",");
        if (entry.readySignature !== readySignature || entry.readyCut?.assets !== entry.cut.assets) {
          entry.readySignature = readySignature;
          entry.readyCut = Object.freeze({ descriptor: entry.product.descriptor, assets: entry.cut.assets,
            clusters: Object.freeze(clusters), pages: Object.freeze([...pages]), primitiveCount });
        }
        return entry.readyCut!;
      });
      const signature = capture.entries.map((entry, i) => `${entry.product.productGeneration}/${entry.product.contentRevision}/${this.cutIdentity(cuts[i]!)}`).join(";");
      if (this.current?.valid && this.current.source === capture.source &&
          this.current.sourceSignature === signature && this.current.materialRevision === input.materialRevision &&
          this.currentViews === viewRevision) {
        this.current.source.assertCurrent(command);
        this.current.assertMaterials(command);
        const stable = this.current;
        command.onBeforeFinish.addOne(() => {
          stable.source.assertCurrent(command);
          stable.assertMaterials(command);
        });
        this.current.observeUse(command);
        return { snapshot: this.current, rebuilt: false };
      }
      if (this.pending !== null) { throw new Error("GI World already encoded a candidate in this command"); }
      if (this.generation >= 0xfffffffe) {
        throw new RangeError("GI World slot generation exhausted; retire this world epoch before reuse");
      }
      const leases: GeometryQueryGeometryLease[] = [];
      let candidate: GiBrickPoolSnapshot | null = null;
      let material: ReturnType<typeof input.retainMaterial> | undefined;
      try {
        for (let i = 0; i < capture.entries.length; i++) {
          leases.push(capture.entries[i]!.product.retainQueryGeometry(command, undefined, cuts[i]));
        }
        material = input.retainMaterial();
        if (!material.valid || !material.isCurrent(command)) { throw new Error("GI material capture is stale"); }
        candidate = await GiBrickPoolSnapshot.create({ device: this.device, generation: this.generation + 1,
          bricks, source: capture.source, leases, missingCoverage, materialDirectory: input.materialDirectory,
          materialRevision: input.materialRevision, sourceSignature: signature,
          logicalCapacity, pendingCapacity: this.settings.pendingBrickCapacity, referenceCapacity: this.settings.sourceReferenceCapacity, physicalCapacity: this.settings.brickCapacity,
          maximumBytes: this.settings.maxWorldBytes - this.allocatedBytes,
          previous: this.current ?? undefined, materialLease: material, accounting: this.accounting });
        this.assertLive(command);
        if (this.capture !== capture || this.demand.version !== viewRevision) {
          throw new Error("GI demand changed during asynchronous candidate construction");
        }
        const capturedProducts = capture.entries.map((entry) => ({ product: entry.product,
          revision: entry.product.contentRevision, generation: entry.product.productGeneration }));
        candidate.addGuard(() => {
          if (capturedProducts.some((entry) => !entry.product.publicationActive ||
              entry.product.contentRevision !== entry.revision || entry.product.productGeneration !== entry.generation)) {
            throw new Error("GI Product coverage changed before consumer submission");
          }
        });
        candidate.encode(command);
        const prepared = candidate;
        this.pending = command;
        command.onBeforeFinish.addOne(() => {
          this.assertLive(command);
          capture!.source.assertCurrent(command);
          if (this.demand.version !== viewRevision || this.capture !== capture) {
            throw new Error("GI demand changed before submission");
          }
        });
        command.observeSubmission({
          submitted: () => {
            const previous = this.current;
            this.current = prepared;
            this.currentViews = viewRevision;
            this.generation = prepared.generation;
            this.submittedFrame++;
            this.pending = null;
            this.retireSnapshot(previous);
            if (this.stopped) { this.retireSnapshot(this.current); this.current = null; }
          },
          aborted: () => { this.pending = null; this.retireSnapshot(prepared); },
          failed: (error) => { this.pending = null; this.failure = error; this.retireSnapshot(prepared); }
        });
        return { snapshot: candidate, rebuilt: true };
      } catch (error) {
        if (candidate !== null) { this.retireSnapshot(candidate); }
        else { for (const lease of leases) { lease.release(); } material?.release(); }
        throw error;
      }
    } finally {
      this.preparing = false;
    }
  }

  get allocatedBytes(): number {
    let bytes = this.current?.byteLength ?? 0;
    for (const snapshot of this.retired) { bytes += snapshot.byteLength; }
    for (const capture of this.retiredCaptures) {
      bytes += capture.source.sourceSnapshot.size + capture.source.identitySnapshot.size;
      for (const entry of capture.entries) { bytes += entry.working.byteLength; }
    }
    if (this.capture !== null) {
      bytes += this.capture.source.sourceSnapshot.size + this.capture.source.identitySnapshot.size;
      for (const entry of this.capture.entries) { bytes += entry.working.byteLength; }
    }
    return bytes;
  }

  acquireSnapshot(command: GPUCommandContext): GiBrickPoolSnapshot {
    this.assertLive(command);
    if (this.current === null || this.currentViews !== this.demand.version) {
      throw new Error("GI World has no current submitted source directory for this View union");
    }
    this.current.source.assertCurrent(command);
    this.current.assertMaterials(command);
    const stable = this.current;
    command.onBeforeFinish.addOne(() => {
      stable.source.assertCurrent(command);
      stable.assertMaterials(command);
    });
    this.current.observeUse(command);
    return this.current;
  }

  retire(): void {
    if (this.stopped) { return; }
    this.stopped = true;
    // Open source copies can no longer be submitted after this owner retires.
    // Aborting invokes all command observers before any underlying resource reuse.
    const command = this.pending ?? this.capture?.command;
    if (command !== undefined && command !== null && !command.closed) {
      command.abort(new Error("GI World retired during frame preparation"));
    }
    this.releaseDemand();
    this.demand.clear();
    this.retireSnapshot(this.current);
    this.current = null;
  }
}

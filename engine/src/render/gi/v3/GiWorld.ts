import {
  geometryQueryIndex,
  geometryQueryClusterGroup,
} from "../../../assets/geometry-product/GeometryQueryProduct.js";
import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { GpuScene, InstanceSetHandle } from "../../../gpu/GpuScene.js";
import { GeometryQueryInstanceSnapshot } from "../../../gpu/GeometryQueryInstanceSnapshot.js";
import { GeometryQueryWorkingSet } from "../../../gpu/GeometryQueryWorkingSet.js";
import { geometryQueryCut, type GeometryQueryCut } from "../../../gpu/GeometryQueryCut.js";
import { geometryQueryDomain } from "../../../gpu/GeometryQueryDomain.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../../gpu/GeometryPageStreamingRuntime.js";
import type {
  VirtualGeometryResidency,
  GeometryQueryGeometryLease,
} from "../../../gpu/VirtualGeometryResidency.js";
import type { ResourceAccounting } from "../../../gpu/ResourceAccounting.js";
import { GiWorldDemand } from "./GiWorldDemand.js";
import { GiBrickPoolSnapshot } from "./GiBrickPool.js";
import { giSourceCatalog } from "./GiSourceCatalog.js";
import { GiVoxelStore, type GiVoxelCapacity } from "./GiVoxelStore.js";
import { GiHybridQuery } from "./GiHybridQuery.js";
import { GiRadianceSolver, type GiRadianceLighting } from "./GiRadianceSolver.js";
import type { WorldRayMaterialSource } from "../../rayquery/WorldRayMaterial.js";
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

/** Scene/device-scoped source and geometry owner. Never submits or uses current
 * GPU readback for work control. Stable frames reuse immutable windows; delayed
 * flags only release pins. The production GI owner switches only in M6. */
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
  private signatureCapture: {
    readonly capture: DemandCapture;
    readonly cuts: readonly GeometryQueryCut[];
    readonly revisions: readonly number[];
    readonly signature: string;
  } | null = null;
  private readonly retired = new Set<GiBrickPoolSnapshot>();
  private readonly retiredCaptures = new Set<DemandCapture>();
  private readonly geometry = new Map<number, GiVoxelStore>();
  private readonly retainedGeometry = new Set<GiVoxelStore>();
  private readonly retiredGeometry = new Set<GiVoxelStore>();
  private geometrySource: GiBrickPoolSnapshot | null = null;
  private geometryPending: GPUCommandContext | null = null;
  private geometrySealing = false;
  private query: GiHybridQuery | null = null;
  private queryPending: GPUCommandContext | null = null;
  private readonly retiredQueries = new Set<GiHybridQuery>();
  private radiance: GiRadianceSolver | null = null;
  private readonly retiredRadiance = new Set<GiRadianceSolver>();
  private radiancePreparing = false;
  private radianceCommand: GPUCommandContext | null = null;
  private radianceCandidate: GiRadianceSolver | null = null;

  /** Changes coalesce at a complete seeded sweep boundary. Existing epochs stay
   * explicitly captured; consumers compare capture epochs with current lighting. */
  async prepareRadiance(
    command: GPUCommandContext,
    lighting: GiRadianceLighting,
    maximumBytes: number,
    batchCapacity = 256,
  ): Promise<GiRadianceSolver> {
    this.assertLive(command);
    if (batchCapacity * 3 > this.settings.worldRayBatchCapacity ||
        batchCapacity > this.settings.surfaceUpdatesPerFrame) {
      throw new RangeError("GI radiance chunk exceeds the admitted ray or per-frame surface budget");
    }
    if (this.radianceCommand === command) {
      const prepared = this.radianceCandidate ?? this.radiance;
      if (prepared !== null) {
        return prepared;
      }
    }
    if (this.radiancePreparing || this.radianceCommand !== null) {
      throw new Error("GI radiance permits one submitted world update");
    }
    this.radiancePreparing = true;
    try {
      const query = await this.prepareQuery(command);
      let solver = this.radiance;
      const changed =
        solver !== null &&
        (solver.lighting.lightEpoch !== lighting.lightEpoch ||
          solver.lighting.environmentEpoch !== lighting.environmentEpoch ||
          solver.lightRevision !== lighting.lights.publicationRevision);
      if (
        solver === null ||
        solver.query !== query ||
        !solver.valid ||
        (changed && solver.completedSweeps >= 2 && solver.atSweepBoundary)
      ) {
        if (this.allocatedBytes + maximumBytes > this.settings.maxWorldBytes) {
          throw new RangeError("GI radiance active/candidate/retired world admission rejected");
        }
        solver = await GiRadianceSolver.create({
          query,
          lighting,
          settings: {
            maximumBytes,
            batchCapacity,
            surfaceUpdatesPerFrame: this.settings.surfaceUpdatesPerFrame,
            querySteps: 64,
            queryRounds: 16,
            deviceEpoch: this.deviceEpoch,
            originEpoch: 1,
          },
          accounting: this.accounting,
        });
        try {
          this.assertLive(command);
        } catch (error) {
          void solver.retire();
          throw error;
        }
        const candidate = solver;
        this.radianceCandidate = candidate;
        command.observeSubmission({
          submitted: () => {
            this.retireRadiance();
            this.radiance = candidate;
            this.radianceCandidate = null;
          },
          aborted: () => {
            this.radianceCandidate = null;
            void candidate.retire();
          },
          failed: () => {
            this.radianceCandidate = null;
            void candidate.retire();
          },
        });
      }
      this.radianceCommand = command;
      solver.encode(command);
      command.observeSubmission({
        submitted: () => {
          this.radianceCommand = null;
        },
        aborted: () => {
          this.radianceCommand = null;
        },
        failed: () => {
          this.radianceCommand = null;
        },
      });
      return solver;
    } catch (error) {
      this.radianceCommand = null;
      if (!command.closed) {
        command.abort(error);
      }
      throw error;
    } finally {
      this.radiancePreparing = false;
    }
  }

  private retireRadiance(): void {
    const solver = this.radiance;
    if (solver !== null) {
      this.radiance = null;
      this.retiredRadiance.add(solver);
      void solver.retire().then(() => this.retiredRadiance.delete(solver));
    }
  }

  constructor(
    private readonly device: GPUDevice,
    readonly deviceEpoch: number,
    private readonly accounting?: ResourceAccounting,
    settings: Partial<GiV3Settings> = {},
  ) {
    this.settings = giV3Settings(settings);
    this.demand = new GiWorldDemand(this.settings);
    void device.lost.then(() => this.retire());
  }

  setView(view: object, camera: readonly [number, number, number]): void {
    this.assertLive();
    if (
      this.preparing ||
      this.pending !== null ||
      this.geometryPending !== null ||
      this.geometrySealing ||
      this.queryPending !== null ||
      this.radiancePreparing ||
      this.radianceCommand !== null
    ) {
      throw new Error("GI View demand changes require a frame boundary");
    }
    this.demand.setView(view, camera);
  }

  releaseView(view: object): void {
    if (
      this.preparing ||
      this.pending !== null ||
      this.geometryPending !== null ||
      this.geometrySealing ||
      this.queryPending !== null ||
      this.radiancePreparing ||
      this.radianceCommand !== null
    ) {
      throw new Error("GI View release requires a frame boundary");
    }
    this.demand.releaseView(view);
    // Demand is invalidated now; old GPU snapshots remain pinned to consumers.
    this.releaseDemand();
  }

  private assertLive(command?: GPUCommandContext): void {
    if (this.stopped || command?.closed || (command !== undefined && command.device !== this.device)) {
      throw new Error("GI World is retired or its command is unavailable");
    }
    if (this.failure !== undefined) {
      throw this.failure;
    }
  }

  private releaseDemand(): void {
    this.signatureCapture = null;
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
    if (!capture.retired || capture.released || !capture.command.closed) {
      return;
    }
    capture.released = true;
    if (capture.fence !== null) {
      void capture.fence.then(
        () => {
          capture.source.destroy();
          this.retiredCaptures.delete(capture);
        },
        () => {
          // Failed fence retains the source until device loss; never physical reuse.
        },
      );
    } else {
      capture.source.destroy();
      this.retiredCaptures.delete(capture);
    }
  }

  private retireSnapshot(snapshot: GiBrickPoolSnapshot | null): void {
    if (snapshot === null) {
      return;
    }
    this.retired.add(snapshot);
    void snapshot.retire().then(() => this.retired.delete(snapshot));
  }

  /** Cold bounded geometry window. The complete directory remains addressable;
   * unscheduled windows stay source-ready/dirty, never geometry-valid. */
  async prepareGeometry(input: {
    command: GPUCommandContext;
    snapshot: GiBrickPoolSnapshot;
    materials: readonly WorldRayMaterialSource[];
    capacity: GiVoxelCapacity;
    feedback?: GPUBuffer;
  }): Promise<GiVoxelStore> {
    this.assertLive(input.command);
    if (
      this.geometryPending !== null ||
      this.geometrySealing ||
      this.queryPending !== null ||
      this.radiancePreparing ||
      this.radianceCommand !== null
    ) {
      throw new Error("GI geometry candidate or source seal is already pending");
    }
    if (this.preparing || this.pending !== null || input.snapshot !== this.current || !input.snapshot.valid) {
      throw new Error("GI geometry requires the submitted current source directory");
    }
    if ((input.capacity.brickCount ?? input.snapshot.bricks.length) > this.settings.pendingBrickCapacity) {
      throw new RangeError("GI geometry window exceeds the admitted pending brick batch");
    }
    const begin = input.capacity.brickBegin ?? 0;
    if (this.geometrySource === input.snapshot) {
      const stable = this.geometry.get(begin);
      if (
        stable !== undefined &&
        stable.valid &&
        stable.capacity.fragmentCapacity === input.capacity.fragmentCapacity &&
        stable.capacity.attachmentCapacity === input.capacity.attachmentCapacity &&
        stable.brickCount === (input.capacity.brickCount ?? input.snapshot.bricks.length)
      ) {
        stable.observeUse(input.command);
        return stable;
      }
    }
    if (this.allocatedBytes + input.capacity.maximumBytes > this.settings.maxWorldBytes) {
      throw new RangeError("GI geometry candidate plus active/retired world exceeds admission");
    }
    this.geometryPending = input.command;
    let candidate: GiVoxelStore | undefined;
    try {
      candidate = await GiVoxelStore.create({
        ...input,
        source: input.snapshot,
        accounting: this.accounting,
      });
      this.assertLive(input.command);
      if (input.snapshot !== this.current) {
        throw new Error("GI source changed during geometry preparation");
      }
      candidate.encode(input.command);
      const prepared = candidate;
      input.command.observeSubmission({
        submitted: () => {
          this.geometryPending = null;
          this.retireQuery();
          if (this.geometrySource !== input.snapshot) {
            for (const store of this.geometry.values()) {
              this.retireGeometry(store);
            }
            this.geometry.clear();
            this.geometrySource = input.snapshot;
          }
          const old = this.geometry.get(begin);
          if (old !== undefined) {
            this.retireGeometry(old);
          }
          this.geometry.set(begin, prepared);
          if (this.stopped) {
            this.retireGeometry(prepared);
            this.geometry.delete(begin);
          }
        },
        aborted: () => {
          this.geometryPending = null;
          this.retireGeometry(prepared);
        },
        failed: (error) => {
          this.geometryPending = null;
          this.failure = error;
          this.retireGeometry(prepared);
        },
      });
      return candidate;
    } catch (error) {
      this.geometryPending = null;
      if (candidate !== undefined) {
        this.retireGeometry(candidate);
      }
      throw error;
    }
  }

  private retireGeometry(store: GiVoxelStore): void {
    this.retiredGeometry.add(store);
    void store.retire().then(() => this.retiredGeometry.delete(store));
  }

  /** Freeze the submitted sparse directory and its exact windows once. Each
   * world or screen batch then captures its own lighting/camera epoch. */
  async prepareQuery(
    command: GPUCommandContext,
    maximumBytes = this.settings.maxWorldBytes - this.allocatedBytes,
  ): Promise<GiHybridQuery> {
    this.assertLive(command);
    if (
      this.queryPending !== null ||
      this.preparing ||
      this.pending !== null ||
      this.geometryPending !== null ||
      this.geometrySealing ||
      this.current === null ||
      this.currentViews !== this.demand.version
    ) {
      throw new Error("GI query requires the submitted current World geometry domain");
    }
    if (this.query?.valid) {
      this.query.observeUse(command);
      return this.query;
    }
    if (this.allocatedBytes + maximumBytes > this.settings.maxWorldBytes) {
      throw new RangeError("GI query candidate and existing world exceed owner admission");
    }
    const source = this.current;
    this.queryPending = command;
    let candidate: GiHybridQuery | undefined;
    try {
      candidate = await GiHybridQuery.create({
        source,
        windows:
          this.geometrySource === source
            ? [...this.geometry].map(([begin, store]) => ({ begin, store }))
            : [],
        maximumBytes,
        baseVoxelSize: this.settings.baseVoxelSize,
        diagnostics: this.settings.diagnostics,
        accounting: this.accounting,
        availableBatchBytes: () =>
          this.settings.maxWorldBytes -
          this.allocatedBytes -
          (candidate !== undefined && this.query !== candidate && !this.retiredQueries.has(candidate)
            ? candidate.allocatedBytes
            : 0),
      });
      this.assertLive(command);
      if (source !== this.current || this.currentViews !== this.demand.version) {
        throw new Error("GI World demand changed during query preparation");
      }
      candidate.encode(command);
      const prepared = candidate;
      command.observeSubmission({
        submitted: () => {
          this.queryPending = null;
          this.retireQuery();
          this.query = prepared;
        },
        aborted: () => {
          this.queryPending = null;
          this.retireQuery(prepared);
        },
        failed: () => {
          this.queryPending = null;
          this.retireQuery(prepared);
        },
      });
      return candidate;
    } catch (error) {
      this.queryPending = null;
      if (candidate !== undefined) {
        this.retireQuery(candidate);
      }
      throw error;
    }
  }

  private retireQuery(query = this.query): void {
    if (query === null) {
      return;
    }
    if (this.query === query) {
      if (this.radiance?.query === query) {
        this.retireRadiance();
      }
      this.query = null;
    }
    this.retiredQueries.add(query);
    void query.retire().then(() => this.retiredQueries.delete(query));
  }

  /** Call after the full immutable source generation has geometry windows.
   * Only completed GPU flags release ordinary pages. Exact pages stay pinned,
   * including pages shared by ordinary and exception clusters. */
  sealGeometry(command: GPUCommandContext): Promise<boolean> {
    this.assertLive(command);
    const source = this.geometrySource;
    if (
      source === null ||
      source !== this.current ||
      this.geometryPending !== null ||
      this.geometrySealing ||
      this.queryPending !== null ||
      this.radiancePreparing ||
      this.radianceCommand !== null
    ) {
      throw new Error("GI source sealing requires a stable geometry generation");
    }
    const stores = [...this.geometry.entries()].sort((a, b) => a[0] - b[0]);
    let cursor = 0;
    for (const [begin, store] of stores) {
      if (store.hasQueryRetains) {
        throw new Error("GI source seal requires retiring prepared queries before releasing source pages");
      }
      if (begin !== cursor) {
        throw new Error("GI source sealing cannot omit or overlap a geometry window");
      }
      cursor += store.brickCount;
    }
    if (cursor !== source.bricks.length) {
      throw new Error("GI source sealing requires complete directory coverage");
    }
    this.geometrySealing = true;
    return Promise.all(stores.map(([, store]) => store.captureSourceUsage(command)))
      .then((results) => {
        if (results.some((result) => result === null)) {
          return false;
        }
        if (!source.valid) {
          return false;
        }
        // Translate each window's own immutable catalog. Reused windows can
        // refer to an older source generation with a different cluster ordering.
        const keys = new Set<string>();
        for (let i = 0; i < stores.length; i++) {
          for (const key of stores[i]![1].source.exactClusterKeys(results[i]!)) {
            keys.add(key);
          }
        }
        const currentRequired = new Uint32Array(source.layout.clusterCount);
        const catalog = new Uint32Array(giSourceCatalog(source.leases).buffer);
        for (let i = 0; i < currentRequired.length; i++) {
          currentRequired[i] = keys.has(`${catalog[i * 16]}/${catalog[i * 16 + 1]}/${catalog[i * 16 + 3]}`)
            ? 1
            : 0;
        }
        source.releaseOrdinarySourcePages(currentRequired);
        return true;
      })
      .finally(() => {
        this.geometrySealing = false;
      });
  }

  async prepare(input: {
    command: GPUCommandContext;
    scene: GpuScene;
    world: InstanceSetHandle;
    products: readonly VirtualGeometryResidency[];
    materialDirectory: GPUBuffer;
    materialRevision: number;
    coverageRevision?: number;
    /** Must retain the real material publication through the last use fence.
     * Directory alone does not own programs/textures or certify currentness. */
    retainMaterial: () => {
      readonly valid: boolean;
      isCurrent(command: GPUCommandContext): boolean;
      release(): void;
    };
    streaming?: GeometryPageStreamingRuntimeV1;
  }): Promise<GiWorldFrame> {
    const { command } = input;
    this.assertLive(command);
    if (
      this.preparing ||
      this.pending !== null ||
      this.geometryPending !== null ||
      this.geometrySealing ||
      this.queryPending !== null ||
      this.radiancePreparing ||
      this.radianceCommand !== null
    ) {
      throw new Error("GI World has an outstanding preparation or unsubmitted candidate");
    }
    if (
      !Number.isSafeInteger(input.materialRevision) ||
      input.materialRevision < 0 ||
      input.materialRevision >= 0xffffffff
    ) {
      throw new RangeError("GI material revision must fit the captured u32 domain");
    }
    this.preparing = true;
    try {
      const logicalCapacity = this.settings.levels * this.settings.logicalBricksPerAxis ** 3;
      const bricks = this.demand.capture(logicalCapacity);
      const viewRevision = this.demand.version;
      let capture = this.capture;
      if (
        capture === null ||
        !capture.source.isCurrent(command) ||
        capture.viewRevision !== viewRevision ||
        capture.entries.length !== input.products.length ||
        input.products.some((product, i) => capture!.entries[i]!.product !== product)
      ) {
        this.releaseDemand();
        const source = new GeometryQueryInstanceSnapshot(
          this.device,
          input.scene,
          input.world,
          this.accounting,
          command,
        );
        const entries: DemandEntry[] = [];
        const serial = ++this.serial;
        try {
          // Empty View union still certifies an empty directory. Do not request
          // full-world geometry simply because no View remains.
          const domain =
            bricks.length === 0
              ? undefined
              : geometryQueryDomain(
                  bricks.map((brick) => brick.bounds),
                  0,
                );
          for (const product of input.products) {
            const empty = geometryQueryCut(
              product.descriptor,
              Array.from({ length: product.descriptor.assetRecords.byteLength / 128 }, () => ({
                active: false,
                domain: null,
                maximumError: 0,
              })),
            );
            const working = await GeometryQueryWorkingSet.create(this.device, source, product, {
              ...(domain === undefined ? {} : { domain }),
              voxelSize: this.settings.baseVoxelSize,
              errorFraction: 0,
              receiver: [0, 0, 0],
              angularFootprint: 0,
              maximumBytes: this.settings.sourceReservationBytes,
            });
            entries.push({ product, working, empty, cut: empty, streaming: input.streaming });
            this.assertLive(command);
          }
          capture = {
            source,
            entries,
            viewRevision,
            serial,
            encodedFrame: 0,
            completedFrame: 0,
            command,
            fence: null,
            retired: false,
            released: false,
          };
          this.capture = capture;
          source.encode(command);
          const frame = this.submittedFrame + 1;
          capture.encodedFrame = frame;
          if (bricks.length > 0) {
            for (const entry of entries) {
              entry.working.encode(command, frame);
            }
          }
          const candidateCapture = capture;
          command.observeSubmission({
            submitted: (fence) => {
              candidateCapture.fence = fence;
              // Submission observers run after command.closed becomes true.
              this.collectCapture(candidateCapture);
              void fence
                .then(async () => {
                  candidateCapture.completedFrame = frame;
                  for (const entry of entries) {
                    if (this.stopped || this.capture !== candidateCapture) {
                      return;
                    }
                    const cut = await entry.working.consumeCompleted(frame + 1, input.streaming);
                    if (this.stopped || this.capture !== candidateCapture) {
                      input.streaming?.withdrawQueryConsumer(entry.working);
                      return;
                    }
                    if (cut !== undefined) {
                      entry.cut = cut;
                    }
                    if (entry.working.error !== undefined) {
                      throw entry.working.error;
                    }
                  }
                })
                .catch((error) => {
                  if (!this.stopped && this.capture === candidateCapture) {
                    this.failure = error;
                  }
                });
            },
            aborted: () => {
              if (this.capture === candidateCapture) {
                this.releaseDemand();
              }
              this.collectCapture(candidateCapture);
            },
            failed: (error) => {
              this.failure = error;
            },
          });
        } catch (error) {
          if (this.capture?.serial === serial) {
            this.capture = null;
          }
          for (const entry of entries) {
            entry.working.retire();
          }
          // If encoding already captured GPU copies, its command owns the
          // original reference until abort/submission, even on later prepare failure.
          if (capture?.serial === serial && capture.command === command) {
            capture.retired = true;
            this.retiredCaptures.add(capture);
            if (!command.closed) {
              command.abort(error);
            }
            this.collectCapture(capture);
          } else {
            source.destroy();
          }
          throw error;
        }
      }
      this.assertLive(command);
      if (this.capture !== capture || capture === null || this.demand.version !== viewRevision) {
        throw new Error("GI View/source epoch changed during preparation");
      }
      if (
        bricks.length > 0 &&
        capture.completedFrame > 0 &&
        capture.entries.some((entry) => entry.cut === entry.empty)
      ) {
        for (const entry of capture.entries) {
          const cut = await entry.working.consumeCompleted(capture.completedFrame + 1, input.streaming);
          if (this.capture !== capture || this.stopped) {
            input.streaming?.withdrawQueryConsumer(entry.working);
            throw new Error("GI delayed demand capture retired");
          }
          if (cut !== undefined) {
            entry.cut = cut;
          }
        }
      }
      const missingCoverage: {
        identity: readonly number[];
        min: readonly number[];
        max: readonly number[];
      }[] = [];
      const cuts = capture.entries.map((entry) => {
        if (entry.streaming !== input.streaming) {
          entry.streaming?.withdrawQueryConsumer(entry.working);
          entry.streaming = input.streaming;
        }
        input.streaming?.requestQueryCut(entry.product, entry.cut, performance.now(), entry.working);
        if (entry.product.queryPagesAvailable(entry.cut.pages, command)) {
          return entry.cut;
        }
        const readyPages = new Set<number>();
        for (const page of entry.cut.pages) {
          if (entry.product.queryPagesAvailable([page], command)) {
            readyPages.add(page);
          }
        }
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
          if (readyPages.has(page)) {
            clusters.push(cluster);
            pages.add(page);
            primitiveCount += index.view.getUint32(index.clusters + cluster * 8 + 4, true) & 65535;
          } else {
            missingGroups.add(group);
          }
        }
        for (const group of missingGroups) {
          const at = index.groups + group * 64;
          missingCoverage.push({
            identity: [
              entry.product.productTableSlot,
              entry.product.productGeneration,
              entry.product.assetReferenceBegin + index.view.getUint32(at + 4, true),
              0,
            ],
            min: [0, 1, 2].map((axis) => index.view.getFloat32(at + 32 + axis * 4, true)),
            max: [0, 1, 2].map((axis) => index.view.getFloat32(at + 44 + axis * 4, true)),
          });
        }
        const readySignature = clusters.join(",");
        if (entry.readySignature !== readySignature || entry.readyCut?.assets !== entry.cut.assets) {
          entry.readySignature = readySignature;
          entry.readyCut = Object.freeze({
            descriptor: entry.product.descriptor,
            assets: entry.cut.assets,
            clusters: Object.freeze(clusters),
            pages: Object.freeze([...pages]),
            primitiveCount,
          });
        }
        return entry.readyCut!;
      });
      const signature = this.sourceSignature(capture, cuts);
      if (
        this.current?.valid &&
        this.current.source === capture.source &&
        this.current.sourceSignature === signature &&
        this.current.materialRevision === input.materialRevision &&
        this.current.coverageRevision === (input.coverageRevision ?? input.materialRevision) &&
        this.currentViews === viewRevision
      ) {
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
      if (this.pending !== null) {
        throw new Error("GI World already encoded a candidate in this command");
      }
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
        if (!material.valid || !material.isCurrent(command)) {
          throw new Error("GI material capture is stale");
        }
        candidate = await GiBrickPoolSnapshot.create({
          device: this.device,
          generation: this.generation + 1,
          bricks,
          source: capture.source,
          leases,
          missingCoverage,
          materialDirectory: input.materialDirectory,
          materialRevision: input.materialRevision,
          coverageRevision: input.coverageRevision,
          sourceSignature: signature,
          logicalCapacity,
          pendingCapacity: this.settings.pendingBrickCapacity,
          referenceCapacity: this.settings.sourceReferenceCapacity,
          physicalCapacity: this.settings.brickCapacity,
          maximumBytes: this.settings.maxWorldBytes - this.allocatedBytes,
          previous: this.current ?? undefined,
          materialLease: material,
          accounting: this.accounting,
        });
        this.assertLive(command);
        if (this.capture !== capture || this.demand.version !== viewRevision) {
          throw new Error("GI demand changed during asynchronous candidate construction");
        }
        const capturedProducts = capture.entries.map((entry) => ({
          product: entry.product,
          revision: entry.product.contentRevision,
          generation: entry.product.productGeneration,
        }));
        candidate.addGuard(() => {
          if (
            capturedProducts.some(
              (entry) =>
                !entry.product.publicationActive ||
                entry.product.contentRevision !== entry.revision ||
                entry.product.productGeneration !== entry.generation,
            )
          ) {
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
        const previous = this.current;
        const reused = new Map<number, GiVoxelStore>();
        // Exact immutable source/cut/material identity and unchanged scene
        // permit retaining an entire window. A ring index is never identity.
        if (previous !== null) {
          const indices = new Map(prepared.bricks.map((brick, index) => [brick.key, index]));
          const candidates = new Set([...this.geometry.values(), ...this.retainedGeometry]);
          for (const store of candidates) {
            const first = store.source.bricks[store.brickBegin];
            const next = first === undefined ? undefined : indices.get(first.key);
            const sameSource = store.source.source.isCurrent(command);
            if (
              next !== undefined &&
              sameSource &&
              store.valid &&
              store.source.materialRevision === prepared.materialRevision &&
              store.source.coverageRevision === prepared.coverageRevision &&
              store.source.sourceSignature === prepared.sourceSignature &&
              Array.from({ length: store.brickCount }, (_, i) => i).every(
                (i) => store.source.bricks[store.brickBegin + i]?.key === prepared.bricks[next + i]?.key,
              )
            ) {
              reused.set(next, store);
            }
          }
        }
        for (const [begin, store] of reused) {
          store.observeUse(command);
          prepared.encodeReusedGeometry(
            command,
            store.data,
            store.source.generation,
            begin,
            store.brickCount,
          );
        }
        if (reused.size > 0) {
          prepared.encodeBuildQueue(command);
        }
        const retained = new Set(reused.values());
        const demandKeys = new Set(prepared.bricks.map((brick) => brick.key));
        const eligible = new Set(
          [...this.geometry.values(), ...this.retainedGeometry].filter(
            (store) =>
              store.valid &&
              store.source.source.isCurrent(command) &&
              store.source.materialRevision === prepared.materialRevision &&
              store.source.coverageRevision === prepared.coverageRevision &&
              store.source.bricks
                .slice(store.brickBegin, store.brickBegin + store.brickCount)
                .every((brick) => demandKeys.has(brick.key)),
          ),
        );
        command.observeSubmission({
          submitted: () => {
            this.retireQuery();
            const prior = new Set([...this.geometry.values(), ...this.retainedGeometry]);
            this.retainedGeometry.clear();
            for (const store of prior) {
              if (!retained.has(store)) {
                if (eligible.has(store)) {
                  this.retainedGeometry.add(store);
                } else {
                  this.retireGeometry(store);
                }
              }
            }
            this.geometry.clear();
            for (const [begin, store] of reused) {
              this.geometry.set(begin, store);
            }
            this.geometrySource = reused.size === 0 ? null : prepared;
            this.current = prepared;
            this.currentViews = viewRevision;
            this.generation = prepared.generation;
            this.submittedFrame++;
            this.pending = null;
            this.retireSnapshot(previous);
            if (this.stopped) {
              this.retireSnapshot(this.current);
              this.current = null;
            }
          },
          aborted: () => {
            this.pending = null;
            this.retireSnapshot(prepared);
          },
          failed: (error) => {
            this.pending = null;
            this.failure = error;
            this.retireSnapshot(prepared);
          },
        });
        return { snapshot: candidate, rebuilt: true };
      } catch (error) {
        if (candidate !== null) {
          this.retireSnapshot(candidate);
        } else {
          for (const lease of leases) {
            lease.release();
          }
          material?.release();
        }
        throw error;
      }
    } finally {
      this.preparing = false;
    }
  }

  private sourceSignature(capture: DemandCapture, cuts: readonly GeometryQueryCut[]): string {
    const previous = this.signatureCapture;
    const revisions = capture.entries.map(({ product }) => product.contentRevision);
    if (
      previous?.capture === capture &&
      cuts.every((cut, index) => cut === previous.cuts[index] && revisions[index] === previous.revisions[index])
    ) {
      return previous.signature;
    }
    const signature = capture.entries.map(({ product }, index) =>
      `${product.productTableSlot}/${product.productGeneration}/${revisions[index]}/${cuts[index]!.clusters.join(",")}`
    ).join(";");
    this.signatureCapture = { capture, cuts, revisions, signature };
    return signature;
  }

  get allocatedBytes(): number {
    let bytes = this.current?.byteLength ?? 0;
    // Solver banks/scratch and both query batches reserve against their retained
    // query, including preparation and retirement. Do not count them twice here.
    bytes += this.query?.allocatedBytes ?? 0;
    for (const query of this.retiredQueries) {
      bytes += query.allocatedBytes;
    }
    for (const store of this.geometry.values()) {
      bytes += store.byteLength;
    }
    for (const store of this.retiredGeometry) {
      bytes += store.byteLength;
    }
    for (const store of this.retainedGeometry) {
      bytes += store.byteLength;
    }
    for (const snapshot of this.retired) {
      bytes += snapshot.byteLength;
    }
    for (const capture of this.retiredCaptures) {
      bytes += capture.source.sourceSnapshot.size + capture.source.identitySnapshot.size;
      for (const entry of capture.entries) {
        bytes += entry.working.byteLength;
      }
    }
    if (this.capture !== null) {
      bytes += this.capture.source.sourceSnapshot.size + this.capture.source.identitySnapshot.size;
      for (const entry of this.capture.entries) {
        bytes += entry.working.byteLength;
      }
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
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    if (this.radianceCommand && !this.radianceCommand.closed) {
      this.radianceCommand.abort(new Error("GI World radiance retired"));
    }
    this.retireRadiance();
    if (this.queryPending !== null && !this.queryPending.closed) {
      this.queryPending.abort(new Error("GI World retired during query preparation"));
    }
    this.retireQuery();
    if (this.geometryPending !== null && !this.geometryPending.closed) {
      this.geometryPending.abort(new Error("GI World retired during geometry preparation"));
    }
    for (const store of this.geometry.values()) {
      this.retireGeometry(store);
    }
    this.geometry.clear();
    for (const store of this.retainedGeometry) {
      this.retireGeometry(store);
    }
    this.retainedGeometry.clear();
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

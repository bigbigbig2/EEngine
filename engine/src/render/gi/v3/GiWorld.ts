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
import { GiVoxelWorld, type GiVoxelBuildTiming } from "./GiVoxelWorld.js";
import {
  GiWorldLighting,
  sameGiLightingCapture,
  type GiWorldLightingCapture,
  type GiWorldLightingFrame,
  type GiWorldLightingPolicy,
} from "./GiWorldLighting.js";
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

/** Lets the browser run a frame between two parts of a directory rebuild (W8 P0). */
function yieldTask(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

export interface GiWorldFrame {
  readonly snapshot: GiBrickPoolSnapshot;
  readonly rebuilt: boolean;
}

/** Diagnostics of the M1 source directory (W8 P0): why prepare rebuilt the snapshot
 * and how long its host work took. A rebuild can have several reasons. */
export interface GiWorldPrepareEvidence {
  readonly prepares: number;
  readonly rebuilds: number;
  /** New demand captures (instance snapshot and query working sets). */
  readonly captures: number;
  readonly reasons: Readonly<{
    initial: number;
    view: number;
    source: number;
    signature: number;
    material: number;
    coverage: number;
  }>;
  /** Wall time of prepare calls that rebuilt (ms, including awaits). */
  readonly lastRebuildMs: number;
  readonly maxRebuildMs: number;
}

/** Scene/device-scoped source, world store and world lighting owner (scheme S).
 * Never submits or uses current GPU readback for work control; delayed fenced
 * metadata only stops idle cold builds and releases source pins. The production
 * GI owner switches only in W5. Command order per frame: prepare (M1 source
 * directory) -> prepareGeometry (bind + bounded cold build) -> prepareLighting
 * (four fixed world passes) -> screen consumers of the world trace product. */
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
  private store: GiVoxelWorld | null = null;
  private storeCreation: Promise<GiVoxelWorld> | null = null;
  private geometryPending: GPUCommandContext | null = null;
  private lighting: GiWorldLighting | null = null;
  private lightingPending: GPUCommandContext | null = null;
  private readonly retiredLighting = new Set<GiWorldLighting>();
  private readonly prepareCounts = {
    prepares: 0,
    rebuilds: 0,
    captures: 0,
    reasons: { initial: 0, view: 0, source: 0, signature: 0, material: 0, coverage: 0 },
    lastRebuildMs: 0,
    maxRebuildMs: 0,
  };

  /** Snapshot of the prepare / rebuild counters (diagnostics, W8 P0). */
  get prepareEvidence(): GiWorldPrepareEvidence {
    const counts = this.prepareCounts;
    return Object.freeze({ ...counts, reasons: Object.freeze({ ...counts.reasons }) });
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

  /** The persistent world store (trace product), once a geometry frame created it. */
  get world(): GiVoxelWorld | null {
    return this.store;
  }

  get worldLighting(): GiWorldLighting | null {
    return this.lighting;
  }

  private get busy(): boolean {
    return (
      this.preparing ||
      this.pending !== null ||
      this.geometryPending !== null ||
      this.lightingPending !== null
    );
  }

  /** True when {@link sealGeometry} is legal now: no outstanding command
   * (including a frame command that is encoding lighting) and the bound store
   * carries the current snapshot generation. Asynchronous callers check this
   * instead of racing frame encoding; sealing later is always safe. */
  get sealable(): boolean {
    const snapshot = this.current;
    const store = this.store;
    return !this.stopped && this.failure === undefined && snapshot !== null && store !== null && !this.busy &&
      store.boundGeneration === snapshot.generation;
  }

  setView(view: object, camera: readonly [number, number, number]): void {
    this.assertLive();
    if (this.busy) {
      throw new Error("GI View demand changes require a frame boundary");
    }
    this.demand.setView(view, camera);
  }

  releaseView(view: object): void {
    if (this.busy) {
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

  private readonly retirements = new Set<Promise<void>>();

  private track(retirement: Promise<void>): void {
    this.retirements.add(retirement);
    void retirement.then(
      () => this.retirements.delete(retirement),
      () => this.retirements.delete(retirement)
    );
  }

  private retireSnapshot(snapshot: GiBrickPoolSnapshot | null): void {
    if (snapshot === null) {
      return;
    }
    this.retired.add(snapshot);
    this.track(
      snapshot.retire().then(() => {
        this.retired.delete(snapshot);
        this.store?.forget(snapshot);
      })
    );
  }

  private async ensureStore(): Promise<GiVoxelWorld> {
    if (this.store !== null) {
      return this.store;
    }
    if (this.storeCreation === null) {
      // The persistent store is admitted together with the live source owners.
      const creation = GiVoxelWorld.create(this.device, this.settings, this.accounting);
      this.storeCreation = creation;
      void creation.then(
        (store) => {
          if (this.stopped) {
            void store.retire();
          } else {
            this.store = store;
          }
          this.storeCreation = null;
        },
        () => {
          this.storeCreation = null;
        },
      );
    }
    const store = await this.storeCreation;
    if (this.stopped) {
      throw new Error("GI World retired during world store creation");
    }
    this.store = store;
    return store;
  }

  /**
   * Bind the submitted current source directory to the persistent world store and
   * encode one bounded cold build batch while the delayed backlog is unknown or
   * non-zero. A stable world encodes no build pass at all.
   */
  async prepareGeometry(input: {
    command: GPUCommandContext;
    materials: readonly WorldRayMaterialSource[];
    feedback?: GPUBuffer;
    timing?: GiVoxelBuildTiming;
  }): Promise<GiVoxelWorld> {
    const { command } = input;
    this.assertLive(command);
    if (this.geometryPending !== null || this.lightingPending !== null) {
      throw new Error("GI geometry batch is already pending");
    }
    const snapshot = this.current;
    if (this.preparing || this.pending !== null || snapshot === null || !snapshot.valid) {
      throw new Error("GI geometry requires the submitted current source directory");
    }
    this.geometryPending = command;
    try {
      const store = await this.ensureStore();
      this.assertLive(command);
      if (snapshot !== this.current) {
        throw new Error("GI source changed during geometry preparation");
      }
      const rebound = await store.bindSnapshot(command, snapshot);
      if (rebound || store.buildBacklog !== 0) {
        await store.encodeBuild({
          command,
          snapshot,
          materials: input.materials,
          feedback: input.feedback,
          timing: input.timing,
        });
      } else {
        store.observe(command);
        snapshot.observeUse(command);
      }
      command.observeSubmission({
        submitted: () => {
          this.geometryPending = null;
        },
        aborted: () => {
          this.geometryPending = null;
        },
        failed: (error) => {
          this.geometryPending = null;
          this.failure = error;
        },
      });
      return store;
    } catch (error) {
      this.geometryPending = null;
      if (!command.closed) {
        command.abort(error);
      }
      throw error;
    }
  }

  /**
   * Four fixed world lighting passes. A new owner is created only when the
   * captured light database, environment or physical sky identity changes; epoch
   * changes restart statistics in place.
   */
  async prepareLighting(
    command: GPUCommandContext,
    lighting: GiWorldLightingCapture,
    frame: GiWorldLightingFrame,
    policy?: Partial<GiWorldLightingPolicy>,
  ): Promise<GiWorldLighting> {
    this.assertLive(command);
    const store = this.store;
    if (
      store === null ||
      this.lightingPending !== null ||
      this.preparing ||
      (this.pending !== null && this.pending !== command) ||
      (this.geometryPending !== null && this.geometryPending !== command)
    ) {
      throw new Error("GI world lighting requires the bound world store at a frame boundary");
    }
    this.lightingPending = command;
    try {
      let owner = this.lighting;
      const same =
        owner !== null &&
        owner.valid &&
        owner.world === store &&
        owner.lighting.lights === lighting.lights &&
        owner.lighting.environment === lighting.environment &&
        owner.lighting.physical === lighting.physical;
      if (!same) {
        const candidate = await GiWorldLighting.create({ world: store, lighting, policy, accounting: this.accounting });
        this.assertLive(command);
        const previous = owner;
        owner = candidate;
        command.observeSubmission({
          submitted: () => {
            if (previous !== null) {
              this.retireLighting(previous);
            }
            this.lighting = candidate;
          },
          aborted: () => {
            this.retireLighting(candidate);
          },
          failed: () => {
            this.retireLighting(candidate);
          },
        });
      } else {
        // Same captured resources: epochs and sun are per-frame scalars.
        owner!.updateScalars(lighting);
      }
      owner!.encode(command, frame);
      command.observeSubmission({
        submitted: () => {
          this.lightingPending = null;
        },
        aborted: () => {
          this.lightingPending = null;
        },
        failed: (error) => {
          this.lightingPending = null;
          this.failure = error;
        },
      });
      return owner!;
    } catch (error) {
      this.lightingPending = null;
      if (!command.closed) {
        command.abort(error);
      }
      throw error;
    }
  }

  /**
   * Production lighting owner for frame-encoded updates. A new owner is created
   * (without any command) only when the captured light database, environment or
   * physical sky identity changes; it replaces the previous owner at once and the
   * previous owner retires after its last observed fence. Cold world preparation
   * may run concurrently in a trailing frame transaction.
   */
  async ensureLighting(
    lighting: GiWorldLightingCapture,
    policy?: Partial<GiWorldLightingPolicy>,
  ): Promise<GiWorldLighting> {
    this.assertLive();
    const store = this.store;
    if (store === null || !store.ready) {
      throw new Error("GI world lighting requires an initialized world store");
    }
    const owner = this.lighting;
    if (owner !== null && owner.valid && owner.world === store && sameGiLightingCapture(owner.lighting, lighting)) {
      return owner;
    }
    const candidate = await GiWorldLighting.create({ world: store, lighting, policy, accounting: this.accounting });
    if (this.stopped || this.store !== store) {
      void candidate.retire();
      throw new Error("GI World retired during lighting preparation");
    }
    const previous = this.lighting;
    this.lighting = candidate;
    if (previous !== null) {
      this.retireLighting(previous);
    }
    return candidate;
  }

  /** True when the current lighting owner was created for exactly this capture. */
  lightingMatches(lighting: GiWorldLightingCapture): boolean {
    const owner = this.lighting;
    return owner !== null && owner.valid && owner.world === this.store && sameGiLightingCapture(owner.lighting, lighting);
  }

  /** Four fixed world lighting passes encoded into a frame command. Synchronous;
   * independent of any trailing world preparation transaction. */
  encodeLighting(command: GPUCommandContext, lighting: GiWorldLightingCapture, frame: GiWorldLightingFrame): GiWorldLighting {
    this.assertLive(command);
    const store = this.store;
    const owner = this.lighting;
    if (store === null || !store.ready || owner === null || !owner.valid || owner.world !== store) {
      throw new Error("GI world lighting requires a live lighting owner of the bound world store");
    }
    owner.updateScalars(lighting);
    owner.encode(command, frame);
    return owner;
  }

  private retireLighting(owner: GiWorldLighting): void {
    if (this.lighting === owner) {
      this.lighting = null;
    }
    this.retiredLighting.add(owner);
    this.track(owner.retire().then(() => {
      this.retiredLighting.delete(owner);
    }));
  }

  /** Call after a fenced zero backlog for the current generation: no source page
   * stays pinned (scheme S has no exact surfaces). Returns false while builds remain. */
  sealGeometry(): boolean {
    this.assertLive();
    const snapshot = this.current;
    const store = this.store;
    if (snapshot === null || store === null || this.busy || store.boundGeneration !== snapshot.generation) {
      throw new Error("GI source sealing requires a stable bound geometry generation");
    }
    if (store.buildBacklog !== 0) {
      return false;
    }
    snapshot.releaseSourcePages();
    return true;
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
    if (this.busy) {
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
    const started = performance.now();
    this.prepareCounts.prepares++;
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
        // W8 P0: a new capture and the directory rebuild after it are separate
        // host tasks from the demand capture, so frames can run in between.
        await yieldTask();
        this.assertLive(command);
        if (this.demand.version !== viewRevision) {
          throw new Error("GI View demand changed during preparation");
        }
        // Seed a new capture with the previous complete cut of the same Product.
        // Bricks outside that cut's asset domain fail the M1 coverage certificate
        // (Unknown), so retained bricks keep their slots instead of passing through
        // a transient empty-cut generation that would force a full rebuild.
        const prior = new Map(capture?.entries.map((entry) => [entry.product, entry.cut]) ?? []);
        this.prepareCounts.captures++;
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
            entries.push({ product, working, empty, cut: prior.get(product) ?? empty, streaming: input.streaming });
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
      const rebuilding = !(
        this.current?.valid &&
        this.current.source === capture.source &&
        this.current.sourceSignature === signature &&
        this.current.materialRevision === input.materialRevision &&
        this.current.coverageRevision === (input.coverageRevision ?? input.materialRevision) &&
        this.currentViews === viewRevision
      );
      if (rebuilding) {
        await yieldTask();
        this.assertLive(command);
        if (this.capture !== capture || this.demand.version !== viewRevision) {
          throw new Error("GI View/source epoch changed during preparation");
        }
      }
      if (!rebuilding && this.current !== null) {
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
      const reasons = this.prepareCounts.reasons;
      const current = this.current;
      if (current === null || !current.valid) {
        reasons.initial++;
      } else {
        reasons.view += this.currentViews !== viewRevision ? 1 : 0;
        reasons.source += current.source !== capture.source ? 1 : 0;
        reasons.signature += current.sourceSignature !== signature ? 1 : 0;
        reasons.material += current.materialRevision !== input.materialRevision ? 1 : 0;
        reasons.coverage += current.coverageRevision !== (input.coverageRevision ?? input.materialRevision) ? 1 : 0;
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
        command.observeSubmission({
          submitted: () => {
            // Retained M1 rows keep their slot, generation and clean state, so the
            // persistent world store rebuilds only new or dirty bricks.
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
        this.prepareCounts.rebuilds++;
        this.prepareCounts.lastRebuildMs = performance.now() - started;
        this.prepareCounts.maxRebuildMs = Math.max(this.prepareCounts.maxRebuildMs, this.prepareCounts.lastRebuildMs);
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
    bytes += this.store?.byteLength ?? 0;
    bytes += this.lighting?.byteLength ?? 0;
    for (const owner of this.retiredLighting) {
      bytes += owner.byteLength;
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

  /** Retires every owner; resolves once source leases (geometry pages, material
   * publication), the world store and lighting owners are released after
   * their last observed fences. Idempotent. */
  retire(): Promise<void> {
    if (this.stopped) {
      return this.settled();
    }
    this.stopped = true;
    for (const command of [this.lightingPending, this.geometryPending]) {
      if (command !== null && !command.closed) {
        command.abort(new Error("GI World retired during world update"));
      }
    }
    if (this.lighting !== null) {
      this.retireLighting(this.lighting);
    }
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
    const store = this.store;
    this.store = null;
    if (store !== null) {
      this.track(store.retire());
    }
    return this.settled();
  }

  private async settled(): Promise<void> {
    while (this.retirements.size > 0) {
      await Promise.allSettled([...this.retirements]);
    }
  }
}

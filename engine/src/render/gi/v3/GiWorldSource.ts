import { geometryQueryIndex, geometryQueryClusterGroup } from "../../../assets/geometry-product/GeometryQueryProduct.js";
import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { GpuScene, InstanceSetHandle } from "../../../gpu/GpuScene.js";
import { GeometryQueryInstanceSnapshot } from "../../../gpu/GeometryQueryInstanceSnapshot.js";
import { GeometryQueryWorkingSet } from "../../../gpu/GeometryQueryWorkingSet.js";
import { geometryQueryCut, type GeometryQueryCut } from "../../../gpu/GeometryQueryCut.js";
import { geometryQueryDomain } from "../../../gpu/GeometryQueryDomain.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../../gpu/GeometryPageStreamingRuntime.js";
import type { GeometryQueryGeometryLease, VirtualGeometryResidency } from "../../../gpu/VirtualGeometryResidency.js";
import type { ResourceAccounting, ResourceHandle } from "../../../gpu/ResourceAccounting.js";
import { GI_V3_WORLD_ABI as ABI } from "./GiV3Abi.js";
import { giAssetCoverageCatalog, giLevelCut, giMergeLevelCuts, giSourceCatalog, giUniformLevelCut, type GiLevelCut } from "./GiSourceCatalog.js";
import type { GiV3Settings } from "./GiV3Settings.js";
import {
  GI_HASH_SEED,
  GI_ROW_DIRTY,
  giHashClusters,
  giSameOrigin,
  giSourceChange,
  type GiLevelOrigin,
  type GiSourceChange,
  type GiSourceKey
} from "./GiWorldResidencyPlan.js";

export interface GiMaterialLease {
  readonly valid: boolean;
  isCurrent(command: GPUCommandContext): boolean;
  release(): void;
}

/** Lets the browser run a frame between two parts of a source rebuild. */
function yieldTask(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/**
 * One immutable geometry source of the GI world (V4 stage 1): instance snapshot,
 * pinned query geometry, material publication and the sorted cluster / asset
 * coverage catalog of the coarsest window. Replaces the source half of the old
 * M1 snapshot; the directory itself is the persistent `GiWorldResidency`.
 *
 * A generation is created only when `giSourceChange` says so (coarsest window,
 * instances, Products, materials, coverage or resident pages changed), never
 * because a finer window moved. It retires after the last observed fence.
 */
export class GiWorldSourceGeneration {
  readonly catalog: GPUBuffer;
  readonly layout: Readonly<{ clusterCount: number; assetCount: number; missingCount: number }>;
  private readonly handles: ResourceHandle[] = [];
  private readonly pending = new Set<GPUCommandContext>();
  private readonly uses = new WeakSet<GPUCommandContext>();
  private readonly guards: (() => void)[] = [];
  private readonly currency: (() => boolean)[] = [];
  private fences: Promise<void> = Promise.resolve();
  private retiring = false;
  private destroyed = false;
  private poisoned = false;
  private sealedSources = false;
  private readonly retired: Promise<void>;
  private completeRetirement!: () => void;

  constructor(
    readonly device: GPUDevice,
    /** Source generation (u32, never 0); written into every reference and checked by the build. */
    readonly generation: number,
    readonly source: GeometryQueryInstanceSnapshot,
    readonly leases: readonly GeometryQueryGeometryLease[],
    readonly materialDirectory: GPUBuffer,
    readonly materialRevision: number,
    private readonly materialLease: GiMaterialLease,
    readonly key: GiSourceKey,
    readonly change: GiSourceChange,
    catalogBytes: Uint8Array<ArrayBuffer>,
    layout: { clusterCount: number; assetCount: number; missingCount: number },
    private readonly accounting?: ResourceAccounting
  ) {
    this.retired = new Promise((resolve) => {
      this.completeRetirement = resolve;
    });
    this.layout = Object.freeze({ ...layout });
    this.catalog = device.createBuffer({
      label: "GI V4/source catalog",
      size: catalogBytes.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    if (accounting !== undefined) {
      this.handles.push(
        accounting.created(
          { kind: "buffer", owner: "GI V4/source", category: "resident", bytes: this.catalog.size, label: this.catalog.label },
          this.catalog
        )
      );
    }
    device.queue.writeBuffer(this.catalog, 0, catalogBytes);
    source.retain();
    void device.lost.then(() => this.destroy());
  }

  get byteLength(): number {
    return (
      this.catalog.size +
      this.leases.reduce((sum, lease) => sum + lease.metadataByteLength, 0) +
      this.source.sourceSnapshot.size +
      this.source.identitySnapshot.size
    );
  }

  get valid(): boolean {
    return (
      !this.destroyed &&
      !this.poisoned &&
      this.materialLease.valid &&
      this.source.valid &&
      this.leases.every((lease) => lease.valid)
    );
  }

  /** Source pages were released after a complete build; a later build needs a
   * fresh generation (same capture and catalog, new pins). */
  get sealed(): boolean {
    return this.sealedSources;
  }

  materialsCurrent(command: GPUCommandContext): boolean {
    return this.materialLease.valid && this.materialLease.isCurrent(command);
  }

  addGuard(check: () => void): void {
    this.guards.push(check);
  }

  /** The captured Products are still published under the captured identity. A false
   * value asks for a new generation (GiWorld.needsSource) before any frame uses this one. */
  addCurrency(check: () => boolean): void {
    this.currency.push(check);
  }

  get productsCurrent(): boolean {
    return this.currency.every((check) => check());
  }

  /** Residency-only delayed release once nothing is left to build. Never schedules GPU work. */
  releaseSourcePages(): void {
    if (this.sealedSources || !this.valid) {
      return;
    }
    for (const lease of this.leases) {
      if (lease.releaseUnusedPages === undefined) {
        throw new Error("GI source lease cannot release its pins");
      }
      lease.releaseUnusedPages(new Set());
    }
    this.sealedSources = true;
  }

  observeUse(command: GPUCommandContext): void {
    if (!this.valid || command.closed || command.device !== this.device) {
      throw new Error("GI source generation is unavailable for a new consumer");
    }
    for (const guard of this.guards) {
      guard();
    }
    if (this.uses.has(command)) {
      return;
    }
    this.uses.add(command);
    this.pending.add(command);
    command.onBeforeFinish.addOne(() => {
      for (const guard of this.guards) {
        guard();
      }
    });
    command.observeSubmission({
      submitted: (fence) => {
        this.pending.delete(command);
        this.fences = Promise.all([this.fences, fence]).then(() => undefined);
        void this.fences.catch(() => {
          this.poisoned = true;
        });
        this.collect();
      },
      aborted: () => {
        this.pending.delete(command);
        this.collect();
      },
      failed: () => {
        this.pending.delete(command);
        this.poisoned = true;
        this.collect();
      }
    });
  }

  retire(): Promise<void> {
    if (!this.retiring && !this.destroyed) {
      this.retiring = true;
      for (const handle of this.handles) {
        this.accounting!.setRetired(handle, true);
      }
    }
    this.collect();
    return this.retired;
  }

  private collect(): void {
    if (this.retiring && this.pending.size === 0 && !this.destroyed) {
      void this.fences.then(
        () => this.destroy(),
        () => {
          // A failed fence does not grant physical page reuse; device loss tears it down.
          this.poisoned = true;
        }
      );
    }
  }

  private destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.catalog.destroy();
    for (const handle of this.handles) {
      this.accounting!.destroyed(handle);
    }
    this.materialLease.release();
    for (const lease of this.leases) {
      lease.release();
    }
    this.source.destroy();
    this.completeRetirement();
  }
}


const INITIAL_CHANGE: GiSourceChange = Object.freeze({
  rebuild: true,
  capture: true,
  reasons: Object.freeze({
    initial: true, window: false, instances: false, products: false, material: false, coverage: false, pages: false
  }),
  dirty: GI_ROW_DIRTY.build
});

/**
 * Admits and builds one source generation from retained inputs: the sorted
 * cluster catalog, asset coverage and missing-coverage regions of the leases.
 * Ownership of the leases, the material lease and one source reference moves to
 * the generation only on success. `key` / `change` default to an initial source
 * (oracles build generations directly).
 */
export function createGiWorldSourceGeneration(input: {
  readonly device: GPUDevice;
  readonly generation: number;
  readonly source: GeometryQueryInstanceSnapshot;
  readonly leases: readonly GeometryQueryGeometryLease[];
  /** Clipmap levels the catalog serves (one row per level and cluster of each level's
   * cut; a lease cut without per-level sets serves every level with all its clusters). */
  readonly levels: number;
  readonly missing?: readonly GiMissingCoverage[];
  readonly materialDirectory: GPUBuffer;
  readonly materialRevision: number;
  readonly materialLease: GiMaterialLease;
  readonly key?: GiSourceKey;
  readonly change?: GiSourceChange;
  readonly maximumBytes: number;
  readonly accounting?: ResourceAccounting;
}): GiWorldSourceGeneration {
  const { device, leases, source } = input;
  const missing = input.missing ?? [];
  if (!Number.isInteger(input.levels) || input.levels < 1 || input.levels > 16) {
    throw new RangeError("GI source catalog needs 1-16 clipmap levels");
  }
  const catalog = giSourceCatalog(leases, input.levels);
  const clusterCount = catalog.rows;
  const assetCount = leases.reduce((sum, lease) => sum + lease.cut.assets.length, 0);
  const catalogBytes = 64 + clusterCount * ABI.clusterBytes + (assetCount + missing.length) * ABI.assetCoverageBytes;
  const bytes =
    catalogBytes +
    leases.reduce((sum, lease) => sum + lease.metadataByteLength, 0) +
    source.sourceSnapshot.size +
    source.identitySnapshot.size;
  const maximum = Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize);
  if (
    !Number.isInteger(input.generation) ||
    input.generation < 1 ||
    input.generation >= 0xffffffff ||
    !Number.isSafeInteger(input.maximumBytes) ||
    !Number.isSafeInteger(bytes) ||
    bytes > input.maximumBytes ||
    catalogBytes > maximum ||
    clusterCount >= 0xffffffff ||
    assetCount >= 0xffffffff ||
    input.materialDirectory.size < 16 ||
    source.count > device.limits.maxComputeWorkgroupsPerDimension * 128 ||
    !source.valid ||
    !input.materialLease.valid ||
    leases.some((lease) => !lease.valid)
  ) {
    throw new RangeError("GI source catalog exceeds admission before allocation");
  }
  const data = new Uint8Array(catalogBytes);
  const words = new Uint32Array(data.buffer);
  const floats = new Float32Array(data.buffer);
  words[2] = missing.length;
  data.set(catalog.bytes.subarray(0, clusterCount * ABI.clusterBytes), 64);
  data.set(giAssetCoverageCatalog(leases).subarray(0, assetCount * ABI.assetCoverageBytes), 64 + clusterCount * ABI.clusterBytes);
  missing.forEach((region, i) => {
    const at = 16 + clusterCount * 16 + (assetCount + i) * 12;
    words.set(region.identity, at);
    floats.set(region.min, at + 4);
    floats.set(region.max, at + 8);
  });
  const key: GiSourceKey = input.key ?? Object.freeze({
    coarseOrigin: Object.freeze([0, 0, 0]) as GiLevelOrigin,
    instances: source,
    instanceRevision: source.contentRevision,
    products: Object.freeze([]),
    materialRevision: input.materialRevision,
    materialIdentity: input.materialDirectory,
    coverageRevision: input.materialRevision,
    readyHash: GI_HASH_SEED
  });
  return new GiWorldSourceGeneration(
    device,
    input.generation,
    source,
    leases,
    input.materialDirectory,
    input.materialRevision,
    input.materialLease,
    key,
    input.change ?? INITIAL_CHANGE,
    data,
    { clusterCount, assetCount, missingCount: missing.length },
    input.accounting
  );
}

interface CaptureEntry {
  readonly product: VirtualGeometryResidency;
  readonly working: GeometryQueryWorkingSet;
  readonly empty: GiLevelCut;
  cut: GiLevelCut;
  readyHash?: number;
  readyCut?: GiLevelCut;
  missing?: readonly GiMissingCoverage[];
  streaming?: GeometryPageStreamingRuntimeV1;
}

export interface GiMissingCoverage {
  readonly identity: readonly number[];
  readonly min: readonly number[];
  readonly max: readonly number[];
}

interface Capture {
  readonly source: GeometryQueryInstanceSnapshot;
  readonly entries: readonly CaptureEntry[];
  readonly coarseOrigin: GiLevelOrigin;
  readonly serial: number;
  encodedFrame: number;
  completedFrame: number;
  command: GPUCommandContext;
  fence: Promise<void> | null;
  retired: boolean;
  released: boolean;
}

export interface GiWorldSourceInput {
  readonly command: GPUCommandContext;
  readonly scene: GpuScene;
  readonly world: InstanceSetHandle;
  readonly products: readonly VirtualGeometryResidency[];
  /** Origin of the coarsest clipmap window; the query domain is that window. */
  readonly coarseOrigin: GiLevelOrigin;
  readonly materialDirectory: GPUBuffer;
  readonly materialRevision: number;
  /** Object identity of the material projection the directory was planned from. */
  readonly materialIdentity: object;
  readonly coverageRevision?: number;
  /** Must retain the real material publication through the last use fence. */
  readonly retainMaterial: () => GiMaterialLease;
  readonly streaming?: GeometryPageStreamingRuntimeV1;
  /** The published generation, or null before the first one. */
  readonly previous: GiWorldSourceGeneration | null;
  /** Maximum bytes the new generation may add. */
  readonly maximumBytes: number;
}

/**
 * Capture owner of the GI geometry source: one instance snapshot and one query
 * working set per Product for the coarsest window. A capture is replaced only
 * when that window, the instance publication or the Product list changes. The
 * query result arrives through the working set's fenced delayed consumption,
 * never as current-frame control.
 */
export class GiWorldSource {
  private capture: Capture | null = null;
  private readonly retiredCaptures = new Set<Capture>();
  private serial = 0;
  private generationCounter = 0;
  private submittedFrame = 0;
  private stopped = false;
  private failure: unknown;
  /** New captures created (instance snapshot and working sets). */
  captures = 0;

  constructor(
    private readonly device: GPUDevice,
    private readonly settings: GiV3Settings,
    private readonly accounting?: ResourceAccounting
  ) {}

  /** Bytes of the open captures (instance snapshots and working sets). */
  get captureBytes(): number {
    let bytes = 0;
    for (const capture of [...this.retiredCaptures, ...(this.capture === null ? [] : [this.capture])]) {
      bytes += capture.source.sourceSnapshot.size + capture.source.identitySnapshot.size;
      for (const entry of capture.entries) {
        bytes += entry.working.byteLength;
      }
    }
    return bytes;
  }

  /** Whether the published generation is still the source of `coarseOrigin`. */
  coversWindow(generation: GiWorldSourceGeneration | null, coarseOrigin: GiLevelOrigin): boolean {
    return generation !== null && giSameOrigin(generation.key.coarseOrigin, coarseOrigin);
  }

  private assertLive(command: GPUCommandContext): void {
    if (this.stopped || command.closed || command.device !== this.device) {
      throw new Error("GI world source is retired or its command is unavailable");
    }
    if (this.failure !== undefined) {
      throw this.failure;
    }
  }

  private releaseCapture(): void {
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

  private collectCapture(capture: Capture): void {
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
        }
      );
    } else {
      capture.source.destroy();
      this.retiredCaptures.delete(capture);
    }
  }

  /** Window of the coarsest level in world units (the query domain). */
  private coarseDomain(origin: GiLevelOrigin) {
    const edge = this.settings.baseVoxelSize * 2 ** (this.settings.levels - 1) * 8;
    const span = this.settings.logicalBricksPerAxis * edge;
    const min = [origin[0] * edge, origin[1] * edge, origin[2] * edge] as const;
    const max = [min[0] + span, min[1] + span, min[2] + span] as const;
    return geometryQueryDomain([{ min, max }], 0);
  }

  /**
   * Returns a new generation (its copies and queries encoded into
   * `input.command`) when the source changed, or null when `input.previous`
   * still describes the world. Host work is split into tasks so frames run in
   * between; it runs only on a real source change.
   */
  async prepare(input: GiWorldSourceInput): Promise<GiWorldSourceGeneration | null> {
    const { command } = input;
    this.assertLive(command);
    let capture = this.capture;
    if (
      capture === null ||
      !capture.source.isCurrent(command) ||
      !giSameOrigin(capture.coarseOrigin, input.coarseOrigin) ||
      capture.entries.length !== input.products.length ||
      input.products.some((product, i) => capture!.entries[i]!.product !== product)
    ) {
      await yieldTask();
      this.assertLive(command);
      capture = await this.newCapture(input);
    }
    this.assertLive(command);
    if (capture.completedFrame > 0 && capture.entries.some((entry) => entry.cut === entry.empty)) {
      for (const entry of capture.entries) {
        const cut = await entry.working.consumeCompleted(capture.completedFrame + 1, input.streaming);
        if (this.capture !== capture || this.stopped) {
          input.streaming?.withdrawQueryConsumer(entry.working);
          throw new Error("GI delayed source capture retired");
        }
        if (cut !== undefined) {
          entry.cut = giUniformLevelCut(cut, this.settings.levels);
        }
      }
    }
    const { cuts, missing, readyHash } = this.readyCuts(capture, input);
    const key: GiSourceKey = Object.freeze({
      coarseOrigin: capture.coarseOrigin,
      instances: input.scene,
      instanceRevision: capture.source.contentRevision,
      products: Object.freeze(
        capture.entries.map((entry) => ({
          product: entry.product,
          revision: entry.product.contentRevision,
          generation: entry.product.productGeneration
        }))
      ),
      materialRevision: input.materialRevision,
      materialIdentity: input.materialIdentity,
      coverageRevision: input.coverageRevision ?? input.materialRevision,
      readyHash
    });
    const previous = input.previous;
    // Compare against the published key even when its leases expired: an
    // unchanged key re-pins the same source without invalidating any row.
    const change = giSourceChange(previous?.key ?? null, key);
    if (!change.rebuild && previous !== null && previous.valid && !previous.sealed) {
      return null;
    }
    await yieldTask();
    this.assertLive(command);
    if (this.capture !== capture) {
      throw new Error("GI source capture changed during preparation");
    }
    return this.createGeneration(input, capture, cuts, missing, key, change);
  }

  private async newCapture(input: GiWorldSourceInput): Promise<Capture> {
    const { command } = input;
    // Seed a new capture with the previous complete cut of the same Product, so
    // bricks keep their sources while the new query is in flight.
    const prior = new Map(this.capture?.entries.map((entry) => [entry.product, entry.cut]) ?? []);
    this.captures++;
    this.releaseCapture();
    const source = new GeometryQueryInstanceSnapshot(this.device, input.scene, input.world, this.accounting, command);
    const entries: CaptureEntry[] = [];
    const serial = ++this.serial;
    let capture: Capture | null = null;
    try {
      const domain = this.coarseDomain(input.coarseOrigin);
      for (const product of input.products) {
        const levels = this.settings.levels;
        const empty = giUniformLevelCut(
          geometryQueryCut(
            product.descriptor,
            Array.from({ length: product.descriptor.assetRecords.byteLength / 128 }, () => ({
              active: false,
              domain: null,
              maximumError: 0
            }))
          ),
          levels
        );
        // GI world V4 unit A: the delayed demand's error is level 0's (base voxel size x
        // levelErrorFraction / instance scale, object space); every level takes its own
        // coverage-error cut from it, so coarse levels voxelize coarse clusters.
        const working = await GeometryQueryWorkingSet.create(this.device, source, product, {
          domain,
          voxelSize: this.settings.baseVoxelSize,
          errorFraction: this.settings.levelErrorFraction,
          receiver: [0, 0, 0],
          angularFootprint: 0,
          maximumBytes: this.settings.sourceReservationBytes,
          selectCut: (descriptor, demands) => giLevelCut(descriptor, demands, levels)
        });
        entries.push({ product, working, empty, cut: prior.get(product) ?? empty, streaming: input.streaming });
        this.assertLive(command);
      }
      capture = {
        source,
        entries,
        coarseOrigin: input.coarseOrigin,
        serial,
        encodedFrame: 0,
        completedFrame: 0,
        command,
        fence: null,
        retired: false,
        released: false
      };
      this.capture = capture;
      source.encode(command);
      const frame = this.submittedFrame + 1;
      capture.encodedFrame = frame;
      for (const entry of entries) {
        entry.working.encode(command, frame);
      }
      const candidate = capture;
      command.observeSubmission({
        submitted: (fence) => {
          this.submittedFrame++;
          candidate.fence = fence;
          this.collectCapture(candidate);
          void fence
            .then(async () => {
              candidate.completedFrame = frame;
              for (const entry of entries) {
                if (this.stopped || this.capture !== candidate) {
                  return;
                }
                const cut = await entry.working.consumeCompleted(frame + 1, input.streaming);
                if (this.stopped || this.capture !== candidate) {
                  input.streaming?.withdrawQueryConsumer(entry.working);
                  return;
                }
                if (cut !== undefined) {
                  entry.cut = giUniformLevelCut(cut, this.settings.levels);
                }
                if (entry.working.error !== undefined) {
                  throw entry.working.error;
                }
              }
            })
            .catch((error) => {
              if (!this.stopped && this.capture === candidate) {
                this.failure = error;
              }
            });
        },
        aborted: () => {
          if (this.capture === candidate) {
            this.releaseCapture();
          }
          this.collectCapture(candidate);
        },
        failed: (error) => {
          this.failure = error;
        }
      });
      return capture;
    } catch (error) {
      if (this.capture?.serial === serial) {
        this.capture = null;
      }
      for (const entry of entries) {
        entry.working.retire();
      }
      if (capture !== null && capture.command === command) {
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

  /** Resident part of every captured cut. Missing cluster groups become coverage
   * regions so unrelated resident regions stay valid. */
  private readyCuts(capture: Capture, input: GiWorldSourceInput): {
    cuts: GiLevelCut[];
    missing: GiMissingCoverage[];
    readyHash: number;
  } {
    const { command } = input;
    const missing: GiMissingCoverage[] = [];
    let readyHash = GI_HASH_SEED;
    // Per-level hash: the same union can serve levels differently (unit A).
    const levelHash = (levels: readonly (readonly number[])[]): number =>
      levels.reduce((hash, level) => giHashClusters(giHashClusters(hash, [level.length]), level), GI_HASH_SEED);
    const cuts = capture.entries.map((entry) => {
      if (entry.streaming !== input.streaming) {
        entry.streaming?.withdrawQueryConsumer(entry.working);
        entry.streaming = input.streaming;
      }
      input.streaming?.requestQueryCut(entry.product, entry.cut, performance.now(), entry.working);
      if (entry.product.queryPagesAvailable(entry.cut.pages, command)) {
        readyHash = giHashClusters(readyHash, [levelHash(entry.cut.levels)]);
        return entry.cut;
      }
      const readyPages = new Set<number>();
      for (const page of entry.cut.pages) {
        if (entry.product.queryPagesAvailable([page], command)) {
          readyPages.add(page);
        }
      }
      const index = geometryQueryIndex(entry.product.descriptor);
      const ready = (cluster: number): boolean =>
        readyPages.has(index.view.getUint32(index.groups + geometryQueryClusterGroup(index, cluster) * 64, true));
      const missingGroups = new Set<number>();
      for (const cluster of entry.cut.clusters) {
        if (!ready(cluster)) {
          missingGroups.add(geometryQueryClusterGroup(index, cluster));
        }
      }
      // A missing group is a coverage region for every level (conservative: a level
      // whose cut does not use that group still treats the region as not ready).
      const entryMissing: GiMissingCoverage[] = [];
      for (const group of missingGroups) {
        const at = index.groups + group * 64;
        entryMissing.push({
          identity: [
            entry.product.productTableSlot,
            entry.product.productGeneration,
            entry.product.assetReferenceBegin + index.view.getUint32(at + 4, true),
            0
          ],
          min: [0, 1, 2].map((axis) => index.view.getFloat32(at + 32 + axis * 4, true)),
          max: [0, 1, 2].map((axis) => index.view.getFloat32(at + 44 + axis * 4, true))
        });
      }
      const levels = entry.cut.levels.map((level) => level.filter(ready));
      const hash = levelHash(levels);
      if (entry.readyHash !== hash || entry.readyCut?.assets !== entry.cut.assets) {
        entry.readyHash = hash;
        entry.missing = Object.freeze(entryMissing);
        entry.readyCut = giMergeLevelCuts(entry.product.descriptor, entry.cut.assets, levels);
      }
      missing.push(...entry.missing!);
      readyHash = giHashClusters(readyHash, [hash, missingGroups.size]);
      return entry.readyCut!;
    });
    return { cuts, missing, readyHash };
  }

  private createGeneration(
    input: GiWorldSourceInput,
    capture: Capture,
    cuts: readonly GiLevelCut[],
    missing: readonly GiMissingCoverage[],
    key: GiSourceKey,
    change: GiSourceChange
  ): GiWorldSourceGeneration {
    const { command } = input;
    if (this.generationCounter >= 0xfffffffe) {
      throw new RangeError("GI source generation exhausted; retire this world epoch before reuse");
    }
    const leases: GeometryQueryGeometryLease[] = [];
    let material: GiMaterialLease | undefined;
    try {
      for (let i = 0; i < capture.entries.length; i++) {
        leases.push(capture.entries[i]!.product.retainQueryGeometry(command, undefined, cuts[i]));
      }
      material = input.retainMaterial();
      if (!material.valid || !material.isCurrent(command)) {
        throw new Error("GI material capture is stale");
      }
      const generation = createGiWorldSourceGeneration({
        device: this.device,
        generation: this.generationCounter + 1,
        source: capture.source,
        leases,
        levels: this.settings.levels,
        missing,
        materialDirectory: input.materialDirectory,
        materialRevision: input.materialRevision,
        materialLease: material,
        key,
        change,
        maximumBytes: input.maximumBytes,
        ...(this.accounting === undefined ? {} : { accounting: this.accounting })
      });
      this.generationCounter++;
      const captured = capture.entries.map((entry) => ({
        product: entry.product,
        revision: entry.product.contentRevision,
        generation: entry.product.productGeneration
      }));
      // The leases pin every page the generation reads; page commits elsewhere in the
      // Product (its content revision) leave them valid. A withdrawn or republished
      // Product does not: GiWorld.needsSource asks for a new generation and frames skip
      // the world update until it is published, so this only fires on a misuse.
      const current = () =>
        captured.every((entry) => entry.product.publicationActive && entry.product.productGeneration === entry.generation);
      generation.addCurrency(current);
      generation.addGuard(() => {
        if (!current() || leases.some((lease) => !lease.valid)) {
          throw new Error("GI Product coverage changed before consumer submission");
        }
      });
      // The source copy was recorded by its capture command (or is recorded now).
      capture.source.encode(command);
      generation.observeUse(command);
      return generation;
    } catch (error) {
      for (const lease of leases) {
        lease.release();
      }
      material?.release();
      throw error;
    }
  }

  retire(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    const command = this.capture?.command;
    if (command !== undefined && !command.closed) {
      command.abort(new Error("GI world source retired during preparation"));
    }
    this.releaseCapture();
  }
}

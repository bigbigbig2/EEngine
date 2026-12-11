import { Signal } from "../core/Signal.js";
import { CookedAssetCredit } from "../assets/codec/CookedAssetCredit.js";
import { cookedAssetPreparation } from "../assets/codec/CookedAssetPreparation.js";
import {
  preparedGeometryAnalysis,
  geometryAnalysisResidentBytes
} from "../assets/geometry-product/GeometryProductAnalysis.js";
import { snapshotGeometryProductSourceV1 } from "../assets/geometry-product/GeometryProductV1.js";
import { TransparencyMode } from "../material/enums.js";
import type { ModelInstanceContent } from "../scene/ModelInstance.js";
import type { ModelProductAppearance } from "../assets/ModelAsset.js";
import {
  GeometryProductMultiRuntimeV1,
  type GeometryProductShardHandleV1
} from "./GeometryProductMultiRuntime.js";
import { GeometryPageStreamingRuntimeV1 } from "./GeometryPageStreamingRuntime.js";
import { GeometryProductBytePool } from "./GeometryProductBytePool.js";
import type { VirtualGeometryResidencyOptionsV1 } from "./VirtualGeometryResidency.js";
import type { GeometryProductRevisionSourceV1 } from "../assets/geometry-product/GeometryProductV1.js";
import type { GeometryProductDescriptorV1 } from "../assets/geometry-product/GeometryProductV1.js";

interface SharedProduct {
  readonly key: string;
  readonly metadata: Uint8Array;
  readonly cpuBytes: number;
  readonly cancel: AbortController;
  readonly releaseContent: () => void;
  readonly ready: Promise<GeometryProductShardHandleV1>;
  readonly metadataReady: Promise<GeometryProductShardHandleV1>;
  references: number;
  released?: boolean;
}

export interface ResidentModelPart {
  readonly shard: GeometryProductShardHandleV1;
  readonly geometryIndices: readonly number[];
  readonly localAssets: readonly number[];
  readonly exact: boolean;
  readonly appearance: ModelProductAppearance;
}

export interface ResidentModelLease {
  readonly onChanged: Signal<void>;
  readonly content: ModelInstanceContent;
  readonly ready: Promise<void>;
  readonly metadataReady: Promise<void>;
  readonly settled: Promise<void>;
  readonly parts: readonly ResidentModelPart[];
  readonly revision: number;
  readonly complete: boolean;
  readonly error: unknown;
  publish(revision: number, fence: Promise<void>): void;
  release(fence: Promise<void>): Promise<void>;
}

interface Entry {
  readonly onChanged: Signal<void>;
  readonly content: ModelInstanceContent;
  readonly releaseContent: () => void;
  provider?: ReturnType<ModelInstanceContent["acquireGeometry"]>;
  readonly cancel: AbortController;
  readonly parts: ResidentModelPart[];
  ready: Promise<void>;
  readonly metadataReady: Promise<void>;
  settled: Promise<void>;
  revision: number;
  complete: boolean;
  references: number;
  released: boolean;
  readonly readers: Set<object>;
  readonly retired: {
    part: ResidentModelPart;
    revision: number;
    readers: Set<object>;
    fences: Promise<void>[];
  }[];
  readonly retirements: Set<Promise<void>>;
  error?: unknown;
  sourceOwners: number;
  providerClosing: boolean;
  providerReleased: boolean;
  idle: boolean;
  idleOrder: number;
  retirement?: Promise<void>;
}

/** One device epoch's shared content admission, not a world member owner.
 * Independent leases share cooking/metadata/pages but never cancellation.
 * Last release waits the publication/query fence before revoking Product slots. */
export class GpuModelResidency {
  readonly capacityRequested = new Signal<void>();
  private readonly stopCapacityNotifications: () => void;
  private productsValue: GeometryProductMultiRuntimeV1 | undefined;
  private readonly entries = new Map<object, Entry>();
  private readonly ownedEntries = new Set<Entry>();
  private streamingValue: GeometryPageStreamingRuntimeV1 | null = null;
  private destroyed = false;
  private admissions = 0;
  private cacheOrder = 0;
  private readonly worlds = new Map<object, (identity: object) => boolean>();
  private retirements = 0;
  private readonly sharedProducts = new Map<string, SharedProduct>();
  private readonly ownedProducts = new Set<SharedProduct>();
  private readonly sharedParts = new WeakMap<ResidentModelPart, SharedProduct>();
  private sharedMetadataBytes = 0;
  private readonly assetReleases = new WeakMap<ResidentModelPart, () => void>();
  /** Model opening is bounded before providers can fetch metadata or enqueue
   * codec work. Memory/IO/Worker/page-ready credits remain their own owners. */
  private readonly preparation = new CookedAssetCredit({ total: 16, encoded: 0, ready: 0 });

  constructor(
    private readonly device: GPUDevice,
    private readonly options?: Readonly<{
      residency?: VirtualGeometryResidencyOptionsV1;
      metadataBytes?: number;
      cpuMetadataBytes?: number;
    }>
  ) {
    this.stopCapacityNotifications = GeometryProductBytePool.onCapacityRequested(device, () =>
      this.capacityRequested.emit()
    );
  }

  registerWorld(world: object, contains: (identity: object) => boolean): void {
    this.worlds.set(world, contains);
  }

  async releaseWorld(world: object, fence: Promise<void>): Promise<void> {
    await fence;
    this.worlds.delete(world);
    await this.pruneCache();
  }

  async pruneCache(requiredBytes = 0): Promise<void> {
    const limit = this.options?.cpuMetadataBytes ?? 32 * 1024 ** 2;
    const idle = [...this.entries.values()]
      .filter((entry) => entry.idle)
      .sort((a, b) => a.idleOrder - b.idleOrder);
    for (const entry of idle) {
      if (!this.cacheEligible(entry) || this.sharedMetadataBytes + requiredBytes > limit) {
        await this.retireEntry(entry);
      }
    }
  }

  private cacheEligible(entry: Entry): boolean {
    for (const contains of this.worlds.values()) {
      if (contains(entry.content.identity)) {
        return true;
      }
    }
    return false;
  }

  get products(): GeometryProductMultiRuntimeV1 {
    if (this.destroyed) {
      throw new Error("Model residency device epoch is destroyed");
    }
    if (!this.productsValue) {
      this.productsValue = new GeometryProductMultiRuntimeV1(this.device, this.options);
      this.productsValue.onCapacityRequested.subscribe(() => this.capacityRequested.emit());
    }
    return this.productsValue;
  }

  get capacityPending(): boolean {
    return this.productsValue?.capacityPending ?? false;
  }

  get streaming(): GeometryPageStreamingRuntimeV1 | null {
    return this.streamingValue;
  }

  acquire(content: ModelInstanceContent): ResidentModelLease {
    if (this.destroyed) {
      throw new Error("Model residency device epoch is destroyed");
    }
    let entry = this.entries.get(content.identity);
    if (!entry) {
      const releaseContent = content.retain();
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      let metadataResolve!: () => void;
      let metadataReject!: (error: unknown) => void;
      const metadataReady = new Promise<void>((yes, no) => {
        metadataResolve = yes;
        metadataReject = no;
      });
      void metadataReady.catch(() => undefined);
      const ready = new Promise<void>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      entry = {
        onChanged: new Signal<void>(),
        content,
        releaseContent,
        cancel: new AbortController(),
        parts: [],
        ready,
        metadataReady,
        settled: Promise.resolve(),
        revision: 0,
        complete: false,
        references: 0,
        released: false,
        readers: new Set(),
        retired: [],
        retirements: new Set(),
        sourceOwners: 0,
        providerClosing: false,
        providerReleased: false,
        idle: false,
        idleOrder: 0
      };
      this.entries.set(content.identity, entry);
      this.ownedEntries.add(entry);
      const owned = entry;
      owned.settled = (async () => {
        const release = await this.preparation.acquire(
          { total: 1, encoded: 0, ready: 0 },
          0,
          owned.cancel.signal
        );
        try {
          owned.cancel.signal.throwIfAborted();
          if (this.destroyed) throw new Error("Model opening belongs to a destroyed device epoch");
          owned.provider = content.acquireGeometry(content.definition.materials);
          await this.consume(owned, resolve, metadataResolve);
        } finally {
          release();
          this.closeProvider(owned);
        }
      })().catch((error: unknown) => {
        owned.error = error;
        owned.onChanged.emit();
        reject(error);
        metadataReject(error);
        throw error;
      });
      void ready.catch(() => undefined);
      void owned.settled.catch(() => undefined);
    }
    if (entry.idle) {
      entry.idle = false;
      entry.complete = false;
      const resumed = entry;
      resumed.ready = (async () => {
        for (const part of resumed.parts) {
          const release = await part.shard.residency.retainAssets(
            part.localAssets,
            resumed.cancel.signal,
            part.exact
          );
          this.assetReleases.set(part, release);
        }
        resumed.complete = true;
        resumed.revision++;
        resumed.onChanged.emit();
      })().catch((error: unknown) => {
        resumed.error = error;
        resumed.onChanged.emit();
        throw error;
      });
      resumed.settled = resumed.ready;
      void resumed.ready.catch(() => undefined);
    }
    entry.references++;
    const reader = {};
    entry.readers.add(reader);
    const owned = entry;
    let released: Promise<void> | undefined;
    return Object.freeze({
      content,
      onChanged: owned.onChanged,
      ready: owned.ready,
      metadataReady: owned.metadataReady,
      settled: owned.settled,
      get parts() {
        return owned.parts;
      },
      get revision() {
        return owned.revision;
      },
      get complete() {
        return owned.complete;
      },
      get error() {
        return owned.error;
      },
      publish: (revision: number, fence: Promise<void>) => this.acknowledge(owned, reader, revision, fence),
      release: (fence: Promise<void>) => (released ??= this.release(owned, reader, fence))
    });
  }

  private async consume(entry: Entry, ready: () => void, metadataReady: () => void): Promise<void> {
    const usedGeometry = new Set(
      entry.content.geometrySelection ??
        entry.content.definition.primitives.map((primitive) => primitive.geometryIndex)
    );
    for await (const provided of entry.provider!.revisions(entry.cancel.signal)) {
      if (entry.cancel.signal.aborted || this.destroyed) {
        provided.release();
        throw entry.cancel.signal.reason ?? new Error("Model residency device epoch destroyed");
      }
      if (
        provided.sceneAssetIndices &&
        !provided.sceneAssetIndices.some((geometry) => usedGeometry.has(geometry))
      ) {
        provided.release();
        continue;
      }
      let source: GeometryProductRevisionSourceV1;
      try {
        source = snapshotGeometryProductSourceV1(provided);
      } catch (error) {
        provided.release();
        throw error;
      }
      let transferred = false;
      let shard: GeometryProductShardHandleV1 | undefined;
      let products: GeometryProductMultiRuntimeV1 | undefined;
      let shared: SharedProduct | undefined;
      let pendingPart: ResidentModelPart | undefined;
      let releaseAssets: (() => void) | undefined;
      try {
        entry.cancel.signal.throwIfAborted();
        const mapped = await entry.content.mapProduct(source);
        const exact = mapped.materials.some(
          (material) => material.transparency_mode === TransparencyMode.Transparent
        );
        const admittedSource = exact
          ? snapshotGeometryProductSourceV1(transparentActivationSource(source))
          : source;
        await cookedAssetPreparation().prepareGeometryDescriptor(
          admittedSource.descriptor,
          entry.cancel.signal
        );
        products = this.products;
        transferred = true;
        shared = await this.acquireSharedProduct(entry, admittedSource, products);
        shard = await this.waitForShared(shared, entry.cancel.signal, true);
        entry.cancel.signal.throwIfAborted();
        if (mapped.profiles.length !== shard.assetCount) {
          throw new Error("Model profiles do not match admitted Product assets");
        }
        const indices = source.sceneAssetIndices ?? Array.from({ length: shard.assetCount }, (_, i) => i);
        if (indices.length !== shard.assetCount) {
          throw new Error("Model Product geometry dictionary is incomplete");
        }
        const assets = indices.flatMap((geometry, asset) => (usedGeometry.has(geometry) ? [asset] : []));
        const initial = entry.parts.length === 0;
        if (!initial) {
          await this.waitForShared(shared, entry.cancel.signal);
          releaseAssets = await shard.residency.retainAssets(assets, entry.cancel.signal, exact);
        }
        const part = Object.freeze({
          shard,
          appearance: mapped,
          localAssets: Object.freeze(assets),
          exact,
          geometryIndices: Object.freeze([...indices])
        });
        // Only the initial admission exposes metadata early. Later revisions
        // must preserve the currently usable part until activation succeeds.
        this.sharedParts.set(part, shared);
        if (releaseAssets) {
          this.assetReleases.set(part, releaseAssets);
          releaseAssets = undefined;
        }
        const replaces = source.descriptor.replaces;
        if (replaces) {
          const prior = entry.parts.findIndex(
            (value) =>
              value.shard.descriptor.revision === replaces.revision &&
              value.shard.descriptor.productId.every((byte, i) => byte === replaces.productId[i])
          );
          if (prior === -1) {
            throw new Error("Model replacement does not identify an active content revision");
          }
          const previous = entry.parts[prior]!;
          entry.parts[prior] = part;
          entry.retired.push({
            part: previous,
            revision: entry.revision + 1,
            readers: new Set(entry.readers),
            fences: []
          });
        } else {
          entry.parts.push(part);
        }
        entry.revision++;
        entry.onChanged.emit();
        if (initial) pendingPart = part;
        metadataReady();
        if (initial) {
          await this.waitForShared(shared, entry.cancel.signal);
          releaseAssets = await shard.residency.retainAssets(assets, entry.cancel.signal, exact);
          this.assetReleases.set(part, releaseAssets);
          releaseAssets = undefined;
        }
        pendingPart = undefined;
      } catch (error) {
        releaseAssets?.();
        if (pendingPart) {
          entry.parts.splice(entry.parts.indexOf(pendingPart), 1);
          this.sharedParts.delete(pendingPart);
          this.assetReleases.get(pendingPart)?.();
          this.assetReleases.delete(pendingPart);
          entry.revision++;
          entry.onChanged.emit();
        }
        if (shared) {
          await this.releaseSharedProduct(shared);
        } else if (shard && products && !this.destroyed && this.productsValue === products) {
          this.streamingValue?.withdrawProduct(shard.residency);
          await products.release(
            shard.productTableSlot,
            shard.productGeneration,
            this.device.queue.onSubmittedWorkDone()
          );
        } else if (!transferred) {
          source.release();
        }
        throw error;
      }
    }
    if (!entry.parts.length && entry.content.definition.primitives.length) {
      throw new Error("Model producer ended without an admissible Product");
    }
    // A first Product is not a complete Model: spatial shards and other
    // primitives may still be absent. Preserve authored coverage at publication.
    entry.complete = true;
    entry.onChanged.emit();
    ready();
    metadataReady();
  }

  /** Geometry admission is keyed independently of the Model's concrete material
   * binding. The first content lease stays alive until every sharing Model and
   * its publication fences retire; sibling cancellation cannot revoke it. */
  private async acquireSharedProduct(
    entry: Entry,
    source: GeometryProductRevisionSourceV1,
    products: GeometryProductMultiRuntimeV1
  ): Promise<SharedProduct> {
    const descriptor = source.descriptor;
    const key =
      [...descriptor.productId].map((byte) => byte.toString(16).padStart(2, "0")).join("") +
      `/${descriptor.revision}/activation=${Array.from(descriptor.activationPageIds).join(",")}`;
    let metadata: Uint8Array;
    try {
      const estimate = Object.values(descriptor).reduce<number>(
        (sum, value) => sum + (ArrayBuffer.isView(value) ? value.byteLength : 0),
        4096
      );
      if (estimate > (this.options?.cpuMetadataBytes ?? 32 * 1024 ** 2))
        throw new RangeError("Shared Model Geometry descriptor exceeds its configured CPU budget");
      const analysis = preparedGeometryAnalysis(descriptor);
      if (!analysis) throw new Error("Geometry admission requires its completed CPU metadata analysis");
      metadata = analysis.binary;
    } catch (error) {
      source.release();
      throw error;
    }
    const existing = this.sharedProducts.get(key);
    if (existing) {
      if (
        metadata !== existing.metadata &&
        (metadata.length !== existing.metadata.length ||
          !metadata.every((value, index) => value === existing.metadata[index]))
      ) {
        source.release();
        throw new Error("Equal Geometry Product identity has conflicting metadata");
      }
      existing.references++;
      source.release();
      return existing;
    }
    const cpuBytes = geometryAnalysisResidentBytes(descriptor);
    if (this.sharedMetadataBytes + cpuBytes > (this.options?.cpuMetadataBytes ?? 32 * 1024 ** 2)) {
      await this.pruneCache(cpuBytes);
      entry.cancel.signal.throwIfAborted();
      // Another admission may have published this shared identity while idle
      // retirement awaited its source/fence. Join that owner, never duplicate it.
      if (this.sharedProducts.has(key)) {
        return this.acquireSharedProduct(entry, source, products);
      }
    }
    if (this.sharedMetadataBytes + cpuBytes > (this.options?.cpuMetadataBytes ?? 32 * 1024 ** 2)) {
      source.release();
      throw new RangeError("Shared Model Geometry metadata exceeds its configured CPU budget");
    }
    const cancel = new AbortController(),
      retainContent = entry.content.retain();
    entry.sourceOwners++;
    const releaseContent = () => {
      entry.sourceOwners--;
      this.closeProvider(entry);
      retainContent();
    };
    let resolveMetadata!: (handle: GeometryProductShardHandleV1) => void;
    let rejectMetadata!: (error: unknown) => void;
    const metadataReady = new Promise<GeometryProductShardHandleV1>((yes, no) => {
      resolveMetadata = yes;
      rejectMetadata = no;
    });
    void metadataReady.catch(() => undefined);
    const ready = products
      .load(source, { signal: cancel.signal, onMetadataReady: resolveMetadata, metadataOnly: true })
      .then((shard) => {
        if (this.destroyed) throw new Error("Shared geometry belongs to a destroyed device epoch");
        this.streamingValue ??= new GeometryPageStreamingRuntimeV1(this.device, shard.residency);
        this.streamingValue.registerProduct(source, shard.residency);
        this.admissions++;
        return shard;
      });
    void ready.catch(rejectMetadata);
    const shared = { key, metadata, cpuBytes, cancel, releaseContent, ready, metadataReady, references: 1 };
    this.sharedMetadataBytes += cpuBytes;
    this.sharedProducts.set(key, shared);
    this.ownedProducts.add(shared);
    void ready.catch(() => {});
    return shared;
  }

  private waitForShared(
    shared: SharedProduct,
    signal: AbortSignal,
    metadata = false
  ): Promise<GeometryProductShardHandleV1> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener("abort", abort);
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      void (metadata ? shared.metadataReady : shared.ready).then(
        (value) => {
          signal.removeEventListener("abort", abort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        }
      );
    });
  }

  private async releaseSharedProduct(shared: SharedProduct): Promise<void> {
    if (--shared.references > 0) return;
    if (this.sharedProducts.get(shared.key) === shared) this.sharedProducts.delete(shared.key);
    shared.cancel.abort(new Error("Last shared Geometry Product reader retired"));
    try {
      const shard = await shared.ready;
      if (!this.destroyed && this.productsValue) {
        this.streamingValue?.withdrawProduct(shard.residency);
        await this.productsValue.release(shard.productTableSlot, shard.productGeneration, Promise.resolve());
        this.retirements++;
      }
    } catch (error) {
      // Failed admission has no published slot. A failed retirement of a ready
      // shard remains observable and retains its content until device teardown.
      let admitted = false;
      await shared.ready.then(
        () => {
          admitted = true;
        },
        () => {}
      );
      if (admitted && !this.destroyed) {
        throw error;
      }
    }
    this.dropSharedContent(shared);
  }

  private dropSharedContent(shared: SharedProduct): void {
    if (shared.released) return;
    shared.released = true;
    this.ownedProducts.delete(shared);
    this.sharedMetadataBytes -= shared.cpuBytes;
    shared.releaseContent();
  }

  private closeProvider(entry: Entry): void {
    if (
      !entry.provider ||
      !entry.providerClosing ||
      entry.providerReleased ||
      (!this.destroyed && entry.sourceOwners)
    )
      return;
    entry.providerReleased = true;
    entry.provider.release();
  }

  private retirePart(part: ResidentModelPart): Promise<void> {
    const shared = this.sharedParts.get(part);
    if (!shared) throw new Error("Resident Model part has no Geometry ownership");
    this.sharedParts.delete(part);
    this.assetReleases.get(part)?.();
    this.assetReleases.delete(part);
    return this.releaseSharedProduct(shared);
  }

  private acknowledge(entry: Entry, reader: object, revision: number, fence: Promise<void>): void {
    for (const retired of entry.retired) {
      if (revision >= retired.revision && retired.readers.delete(reader)) {
        retired.fences.push(fence);
      }
    }
    this.retireRevisions(entry);
  }

  private retireRevisions(entry: Entry): void {
    for (let i = entry.retired.length - 1; i >= 0; i--) {
      const retired = entry.retired[i]!;
      if (retired.readers.size) {
        continue;
      }
      entry.retired.splice(i, 1);
      const products = this.productsValue;
      const retirement = Promise.all(retired.fences).then(async () => {
        if (this.destroyed || !products || this.productsValue !== products) {
          return;
        }
        await this.retirePart(retired.part);
      });
      entry.retirements.add(retirement);
      void retirement.then(
        () => entry.retirements.delete(retirement),
        (error) => {
          entry.error = error;
        }
      );
    }
  }

  private async release(entry: Entry, reader: object, fence: Promise<void>): Promise<void> {
    // The per-lease fence is part of the reference, not just the final caller's
    // fence. A later caller must not free content still used by an earlier one.
    await fence;
    entry.readers.delete(reader);
    this.acknowledge(entry, reader, Number.MAX_SAFE_INTEGER, fence);
    if (--entry.references !== 0 || this.destroyed) {
      return;
    }
    if (entry.complete && entry.error === undefined && this.cacheEligible(entry)) {
      for (const part of entry.parts) {
        this.assetReleases.get(part)?.();
        this.assetReleases.delete(part);
      }
      entry.idle = true;
      entry.idleOrder = ++this.cacheOrder;
      return;
    }
    await this.retireEntry(entry);
  }

  private retireEntry(entry: Entry): Promise<void> {
    if (entry.released || entry.references > 0 || this.destroyed) {
      return Promise.resolve();
    }
    return (entry.retirement ??= this.retireCachedEntry(entry));
  }

  private async retireCachedEntry(entry: Entry): Promise<void> {
    entry.idle = false;
    if (this.entries.get(entry.content.identity) === entry) {
      this.entries.delete(entry.content.identity);
    }
    entry.cancel.abort(new Error("Model content cache retired"));
    entry.providerClosing = true;
    this.closeProvider(entry);
    const products = this.productsValue;
    try {
      await entry.settled.catch(() => undefined);
      if (this.destroyed) {
        return;
      }
      await Promise.all(entry.retirements);
      if (this.destroyed) {
        return;
      }
      for (const part of entry.parts) {
        if (products && this.productsValue === products) {
          await this.retirePart(part);
        }
      }
      // Empty content is a valid state of a persistent authored world. The
      // device owner retains its tables/pool until epoch teardown; inactive
      // instance rows must never refer to destroyed binding resources.
    } catch (error) {
      // A failed submitted reader fence is quarantined, not a completed CPU
      // release. Epoch teardown remains responsible for the retained content.
      entry.error = error;
      throw error;
    }
    if (!this.destroyed) {
      this.releaseContent(entry);
    }
  }

  private releaseContent(entry: Entry): void {
    if (entry.released) {
      return;
    }
    entry.released = true;
    this.ownedEntries.delete(entry);
    entry.releaseContent();
  }

  evidence() {
    return Object.freeze({
      contents: this.entries.size,
      cachedContents: [...this.entries.values()].filter((entry) => entry.idle).length,
      preparation: this.preparation.evidence(),
      leases: [...this.entries.values()].reduce((n, e) => n + e.references, 0),
      admissions: this.admissions,
      retirements: this.retirements,
      sharedGeometryProducts: this.sharedProducts.size,
      sharedGeometryMetadataBytes: this.sharedMetadataBytes,
      products: this.productsValue?.evidence() ?? null
    });
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.stopCapacityNotifications();
    this.capacityRequested.clear();
    this.streamingValue?.destroy();
    this.streamingValue = null;
    for (const entry of this.ownedEntries) {
      entry.cancel.abort(new Error("Model residency device epoch destroyed"));
      entry.providerClosing = true;
      this.closeProvider(entry);
      this.releaseContent(entry);
    }
    this.entries.clear();
    this.worlds.clear();
    this.productsValue?.destroy();
    this.productsValue = undefined;
    for (const shared of this.ownedProducts) {
      shared.cancel.abort(new Error("Device epoch destroyed"));
      this.dropSharedContent(shared);
    }
    this.sharedProducts.clear();
    this.sharedMetadataBytes = 0;
  }
}

/** Publication-only BLEND exact-cut admission. No frame readback or second
 * streaming path. Native/WEB Product lineage and original release remain intact. */
export function transparentActivationSource(
  source: GeometryProductRevisionSourceV1
): GeometryProductRevisionSourceV1 {
  const descriptor = source.descriptor;
  const directory = new DataView(
    descriptor.groupDirectory.buffer,
    descriptor.groupDirectory.byteOffset,
    descriptor.groupDirectory.byteLength
  );
  const selected = new Set<number>(descriptor.activationPageIds);
  // Material graphs and overrides do not carry a per-meshlet topology proof.
  // Pin all referenced groups in this Product. Ordinary opaque Products keep
  // their normal bootstrap/streaming policy and pay no additional residency.
  for (let group = 0; group < directory.byteLength / 16; group++) {
    selected.add(directory.getUint32(group * 16, true));
  }
  return Object.freeze({
    ...source,
    descriptor: Object.freeze({
      ...descriptor,
      activationPageIds: Uint32Array.from([...selected].sort((a, b) => a - b))
    })
  });
}

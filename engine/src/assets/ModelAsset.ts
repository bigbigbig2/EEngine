import { ModelInstance, type ModelInstanceContent } from "../scene/ModelInstance.js";
import { ModelDefinition } from "./ModelDefinition.js";
import { geometryMaterialCompatibility } from "./GeometryCookCompatibility.js";
import { ReusableGeometryProducts } from "./geometry-product/ReusableGeometryProducts.js";
import type {
  GeometryProductProviderV1,
  GeometryProductRevisionSourceV1
} from "./geometry-product/GeometryProductV1.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import type { VirtualGeometryGeometryProfile } from "../gpu/GpuRenderWorld.js";
import type { SparseOpacityMicromapN3 } from "../geometry/SparseOpacityMicromap.js";

export interface ModelProductAppearance {
  readonly materials: readonly StandardMaterial[];
  readonly profiles: readonly VirtualGeometryGeometryProfile[];
  /** Optional per-asset offline-baked N=3 SW-OMM tables indexed by geometry asset ordinal. */
  readonly opacityMicromaps?: readonly (SparseOpacityMicromapN3 | undefined)[];
}
import type { WebGeometryPageSpillStoreV1 } from "./geometry-product/WebGeometryPageSpillStoreV1.js";
import type { GlbCookMaterialDomain } from "../loaders/gltf/streaming/GlbSceneCatalog.js";

export interface ModelProductTask {
  readonly provider: GeometryProductProviderV1;
  finish(): Promise<void>;
  release(): void | Promise<void>;
}
export interface ModelContentSource {
  readonly store: WebGeometryPageSpillStoreV1;
  readonly task: ModelProductTask;
  readonly createVariant?: (materials: readonly GlbCookMaterialDomain[]) => ModelProductTask;
  /** Immutable offline inputs can reopen after the last geometry reader retires,
   * keeping authored Model handles independent of metadata working-set RAM. */
  readonly recreateTask?: () => ModelProductTask;
  readImageSource?(
    imageIndex: number,
    signal?: AbortSignal
  ): Promise<{ readonly bytes: ArrayBuffer; readonly mimeType?: string }>;
  release(): void;
  readonly maxVariants?: number;
  /** CPU descriptor/analysis bytes retained by one content variant. Defaults to
   * 32MiB for standalone sources. Offline sources forward their aggregate
   * admission limit; this is a check, not a reservation or GPU allocation.
   * Exhaustion rejects content readiness and remains observable by readers. */
  readonly geometryMetadataBytes?: number;
  /** Device-independent material/image mapping, shared by every instance. */
  readonly mapProduct?: (source: GeometryProductRevisionSourceV1) => Promise<ModelProductAppearance>;
  /** Device-independent authored StandardMaterial dictionary (also available on pure deformed GLBs). */
  readonly resolveMaterials?: () => Promise<readonly StandardMaterial[]>;
}

/** Explicit handle to shared device-independent model content, not a CookSession. */
export class ModelAsset {
  #content: ModelContent | undefined;
  readonly released: Promise<void>;
  #release: (() => void) | undefined;
  private constructor(content: ModelContent) {
    this.#content = content;
    this.#release = content.retain();
    this.released = content.released;
  }
  static from(definition: ModelDefinition, source: ModelContentSource): ModelAsset {
    return new ModelAsset(new ModelContent(definition, source));
  }
  /** @internal Retain an existing immutable content owner, never a GPU cache. */
  static _fromContent(content: ModelInstanceContent): ModelAsset {
    if (!(content instanceof ModelContent)) throw new TypeError("Expected canonical model content");
    return new ModelAsset(content);
  }
  private content(): ModelContent {
    if (!this.#content) throw new Error("Model asset handle has been released");
    return this.#content;
  }
  get definition(): ModelDefinition {
    return this.content().definition;
  }
  /** @internal Shared across handles/instances, distinct for independently owned content. */
  get _contentIdentity(): object {
    return this.content().identity;
  }
  /** @internal Borrowed until this handle is released. */
  get _renderContent(): ModelInstanceContent {
    return this.content();
  }
  instantiate(): ModelInstance {
    return new ModelInstance(this.content());
  }
  acquire(): ModelAsset {
    return new ModelAsset(this.content());
  }
  acquireGeometry(
    materials: readonly GlbCookMaterialDomain[] = this.definition.materials
  ): GeometryProductProviderV1 & { release(): void; readonly settled: Promise<void> } {
    return this.content().acquireGeometry(materials);
  }
  readImageSource(index: number, signal?: AbortSignal) {
    const content = this.content();
    return content.readImage(index, signal);
  }
  /** All currently requested CPU content variants are materialized; no GPU readiness implied. */
  async whenContentReady(): Promise<void> {
    const content = this.content();
    const release = content.retain();
    try {
      await content.whenContentReady();
    } finally {
      release();
    }
  }
  release(): void {
    if (this.#content) {
      this.#content = undefined;
      this.#release!();
      this.#release = undefined;
    }
  }
}

class ModelContent {
  readonly identity: object = Object.freeze({});
  readonly #variants = new Map<string, ReusableGeometryProducts>();
  readonly #renderVariants = new Map<string, ModelInstanceContent>();
  readonly #variantReaders = new Map<string, number>();
  readonly #variantRetirements = new Set<Promise<void>>();
  #references = 0;
  #disposed = false;
  get disposed(): boolean {
    return this.#disposed;
  }
  #resolve!: () => void;
  #reject!: (error: unknown) => void;
  readonly released = new Promise<void>((resolve, reject) => {
    this.#resolve = resolve;
    this.#reject = reject;
  });
  constructor(
    readonly definition: ModelDefinition,
    readonly source: ModelContentSource
  ) {
    if (
      source.maxVariants !== undefined &&
      (!Number.isSafeInteger(source.maxVariants) || source.maxVariants < 1)
    )
      throw new RangeError("Model variant capacity must be positive");
    this.#variants.set(this.key(definition.materials), this.products(source.task));
    void this.released.catch(() => {});
  }
  async mapProduct(source: GeometryProductRevisionSourceV1): Promise<ModelProductAppearance> {
    if (!this.source.mapProduct) throw new Error("Model content has no material/profile mapping");
    return this.source.mapProduct(source);
  }
  async resolveMaterials(): Promise<readonly StandardMaterial[]> {
    if (!this.source.resolveMaterials) return [];
    return this.source.resolveMaterials();
  }
  async whenContentReady(): Promise<void> {
    await Promise.all([
      ...[...this.#variants.values()].map((products) => products.settled),
      ...(this.definition.deformationPrimitives.length > 0 && this.source.resolveMaterials
        ? [this.source.resolveMaterials()]
        : [])
    ]);
  }
  renderVariant(materials: readonly GlbCookMaterialDomain[]): ModelInstanceContent {
    const key = this.key(materials);
    if (key === this.key(this.definition.materials)) return this;
    let variant = this.#renderVariants.get(key);
    if (!variant) {
      if (this.#renderVariants.size >= (this.source.maxVariants ?? 8) - 1)
        throw new RangeError("Model render variant capacity exceeded");
      const owned = structuredClone(materials);
      const owner = this;
      variant = Object.freeze({
        identity: Object.freeze({}),
        definition: this.definition,
        get disposed() {
          return owner.disposed;
        },
        retain: () => this.retain(),
        acquireGeometry: () => this.acquireGeometry(owned),
        readImage: (index: number, signal?: AbortSignal) => this.readImage(index, signal),
        mapProduct: (source: GeometryProductRevisionSourceV1) => this.mapProduct(source),
        resolveMaterials: () => this.resolveMaterials(),
        renderVariant: (next: readonly GlbCookMaterialDomain[]) => this.renderVariant(next)
      });
      this.#renderVariants.set(key, variant);
    }
    return variant;
  }
  private key(materials: readonly GlbCookMaterialDomain[]): string {
    if (
      materials.length !== this.definition.materials.length ||
      materials.some((m, i) => m.materialIndex !== this.definition.materials[i]!.materialIndex)
    ) {
      throw new Error("Geometry variant must preserve the model material slot dictionary");
    }
    return JSON.stringify(materials.map(geometryMaterialCompatibility));
  }
  private products(task: ModelProductTask): ReusableGeometryProducts {
    return new ReusableGeometryProducts(
      task.provider,
      this.source.store,
      () => task.finish(),
      () => task.release(),
      false,
      true,
      this.source.geometryMetadataBytes
    );
  }
  retain(): () => void {
    if (this.#disposed) throw new Error("Model content has been released");
    this.#references++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.release();
      }
    };
  }
  acquireGeometry(materials: readonly GlbCookMaterialDomain[]) {
    const key = this.key(materials);
    let products = this.#variants.get(key);
    if (!products) {
      if (this.#variants.size >= (this.source.maxVariants ?? 8))
        throw new RangeError("Model geometry variant capacity exceeded");
      const defaultVariant = key === this.key(this.definition.materials);
      if (defaultVariant && this.source.recreateTask) {
        products = this.products(this.source.recreateTask());
      } else {
        if (!this.source.createVariant)
          throw new Error("Prepared model has no source for an incompatible geometry variant");
        products = this.products(this.source.createVariant(structuredClone(materials)));
      }
      this.#variants.set(key, products);
    }
    const owned = products;
    const release = this.retain();
    let lease: ReturnType<ReusableGeometryProducts["acquire"]>;
    try {
      lease = products.acquire();
    } catch (error) {
      release();
      throw error;
    }
    this.#variantReaders.set(key, (this.#variantReaders.get(key) ?? 0) + 1);
    let closed = false;
    return Object.freeze({
      revisions: (signal?: AbortSignal) => lease.revisions(signal),
      settled: products.settled,
      release: () => {
        if (!closed) {
          closed = true;
          lease.release();
          const readers = this.#variantReaders.get(key)! - 1;
          if (readers > 0) this.#variantReaders.set(key, readers);
          else {
            this.#variantReaders.delete(key);
            if (this.source.recreateTask && this.#variants.get(key) === owned) {
              this.#variants.delete(key);
              owned.release();
              const retirement = owned.waitForRelease();
              this.#variantRetirements.add(retirement);
              void retirement.then(
                () => this.#variantRetirements.delete(retirement),
                () => {}
              );
            }
          }
          release();
        }
      }
    });
  }
  async readImage(index: number, signal?: AbortSignal) {
    if (!this.source.readImageSource) throw new Error("Model has no authored image source");
    const release = this.retain();
    try {
      return await this.source.readImageSource(index, signal);
    } finally {
      release();
    }
  }
  release(): void {
    if (this.#disposed || --this.#references !== 0) return;
    this.#disposed = true;
    for (const products of this.#variants.values()) products.release();
    void this.cleanup().then(this.#resolve, this.#reject);
  }
  private async cleanup(): Promise<void> {
    try {
      const results = await Promise.allSettled([
        ...[...this.#variants.values()].map((value) => value.waitForRelease()),
        ...this.#variantRetirements
      ]);
      const errors = results
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, "Model content task cleanup failed");
    } finally {
      try {
        this.source.release();
      } finally {
        await this.source.store.dispose();
        this.#variants.clear();
        this.#renderVariants.clear();
      }
    }
  }
}

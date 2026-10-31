import { ModelInstance } from "../scene/ModelInstance.js";
import { ModelDefinition } from "./ModelDefinition.js";
import { geometryMaterialCompatibility } from "./GeometryCookCompatibility.js";
import { ReusableGeometryProducts } from "./geometry-product/ReusableGeometryProducts.js";
import type { GeometryProductProviderV1 } from "./geometry-product/GeometryProductV1.js";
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
  readImageSource?(
    imageIndex: number,
    signal?: AbortSignal
  ): Promise<{ readonly bytes: ArrayBuffer; readonly mimeType?: string }>;
  release(): void;
  readonly maxVariants?: number;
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
  private content(): ModelContent {
    if (!this.#content) throw new Error("Model asset handle has been released");
    return this.#content;
  }
  get definition(): ModelDefinition {
    return this.content().definition;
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
  release(): void {
    if (this.#content) {
      this.#content = undefined;
      this.#release!();
      this.#release = undefined;
    }
  }
}

class ModelContent {
  readonly #variants = new Map<string, ReusableGeometryProducts>();
  #references = 0;
  #disposed = false;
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
      false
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
      if (!this.source.createVariant)
        throw new Error("Prepared model has no source for an incompatible geometry variant");
      products = this.products(this.source.createVariant(structuredClone(materials)));
      this.#variants.set(key, products);
    }
    const release = this.retain(),
      lease = products.acquire();
    let closed = false;
    return Object.freeze({
      revisions: (signal?: AbortSignal) => lease.revisions(signal),
      settled: products.settled,
      release: () => {
        if (!closed) {
          closed = true;
          lease.release();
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
      const results = await Promise.allSettled(
        [...this.#variants.values()].map((value) => value.waitForRelease())
      );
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
      }
    }
  }
}

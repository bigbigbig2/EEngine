import { bindAuthoredEmitterRuntime } from "../light/InternalAuthoredEmitterBinding.js";
import { AssetRelease, type AssetAccessObserver } from "../assets/AssetRelease.js";
import { imageTextureHash, readImageTextureDirectory } from "../assets/ImageTextureProduct.js";
import { ImageTextureSource } from "../assets/ImageTextureSource.js";
import { instantiateMaterialProduct, type MaterialProduct } from "../assets/MaterialProduct.js";
import { readInstanceProduct } from "../assets/InstanceProduct.js";
import type { GeometryPackDirectory } from "../assets/geometry-product/GeometryProductAnalysis.js";
import {
  geometryAnalysisResidentBytes,
  preparedGeometryAnalysis
} from "../assets/geometry-product/GeometryProductAnalysis.js";
import type { GeometryProductDescriptorV1 } from "../assets/geometry-product/GeometryProductV1.js";
import { cookedAssetPreparation } from "../assets/codec/CookedAssetPreparation.js";
import { ModelAsset } from "../assets/ModelAsset.js";
import { ModelDefinition } from "../assets/ModelDefinition.js";
import { MemoryWebGeometryPageSpillStoreV1 } from "../assets/geometry-product/WebGeometryPageSpillStoreV1.js";
import { InstanceSet } from "../scene/InstanceSet.js";
import type { Scene } from "../scene/Scene.js";
import type { GeometryProductRevisionSourceV1 } from "../assets/geometry-product/GeometryProductV1.js";
import { meshSdfSourceFromBlobsV1 } from "../assets/geometry-product/GeometryMeshSdfSourceV1.js";
import type { CookedGeometryRegistration, CookedRangeSpan } from "../assets/codec/CookedAssetProtocol.js";
import { mat4Identity } from "../core/math/Mat4.js";
import {
  decodeSparseOpacityMicromapN3Strict,
  validateReleaseOpacityMicromapBinding,
  type SparseOpacityMicromapN3
} from "../geometry/SparseOpacityMicromap.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import { planReleaseStartup, type ReleaseStartupPlan } from "../assets/ReleaseStartup.js";

interface SceneProduct {
  schema: "eengine-scene-product-v1";
  material: string;
  images: string[];
  models: string[];
  cellPages: string[];
  cellCount: number;
  placements: number;
  sourcePlacements: number;
  sourceTriangles: number;
  bounds: number[];
  source: {
    path: string;
    bytes: number;
    sha256: string;
    triangles: number;
    meshes: number;
    primitives: number;
    materials: number;
    textures: number;
    images: number;
  };
  evidence: { qualityEvaluated: boolean; cookMode: string; runtimeGeometryCook: number };
}
interface ModelProduct {
  schema: "eengine-model-product-v2";
  geometry: string;
  materials: number[];
  domains: {
    asset: number;
    slot: number;
    source: number;
    boundsSphere?: readonly [number, number, number, number];
  }[];
}
interface GeometryProduct {
  schema: "eengine-geometry-release-v1";
  productId: string;
  metadata: string;
  pages: { geometry: string; query: string }[];
  /** Mesh SDF page blobs in pack order (GI P2-1); absent when the pack has no SDF section. */
  meshSdf?: string[];
  /** Optional per-asset N=3 SW-OMM binary blobs (M1/R1.07); null/absent for pure opaque assets (0 B). */
  opacityMicromaps?: (string | null)[];
  /** Required per-asset identity bindings when `opacityMicromaps` is present (R1.07). */
  opacityMicromapBindings?: (Record<string, unknown> | null)[];
}
interface PreparedReleaseGeometry {
  readonly product: GeometryProduct;
  readonly profiles: readonly import("../gpu/GpuRenderWorld.js").VirtualGeometryGeometryProfile[];
  readonly pack: GeometryPackDirectory & { readonly descriptor: GeometryProductDescriptorV1 };
  readonly opacityMicromaps?: readonly (SparseOpacityMicromapN3 | undefined)[];
}
interface GeometryMetadataEntry {
  readonly controller: AbortController;
  ready: Promise<PreparedReleaseGeometry>;
  users: number;
  charge: number;
}
export interface AssetReleaseCellEntry {
  key: string;
  blob: string;
  count: number;
  bounds: number[];
}
type CellEntry = AssetReleaseCellEntry;
export interface AssetReleaseSceneOptions {
  /** CPU metadata admission, including the loader's conservative expansion charge. */
  readonly geometryMetadataBytes?: number;
  readonly locatorCacheBytes?: number;
  /** Maximum simultaneously active authored placements. CPU membership only;
   * device buffers still negotiate their own limits before GPU publication. */
  readonly activePlacementCapacity?: number;
  /** Concurrent authenticated range reads; independent of decode workers. */
  readonly rangeConcurrency?: number;
}
export interface AssetReleaseAttachment {
  /** Removes only the CPU membership added by this attachment. Await
   * Renderer.releaseScene before closing its final Release source owner. */
  detach(): void;
  readonly cells: number;
  readonly placements: number;
}
export interface ProgressiveReleaseAttachment {
  readonly remaining: boolean;
  finishStartup?(): void;
  advance(): Promise<void>;
  detach(): void;
}
interface CellProduct {
  schema: "eengine-cell-product-v1";
  key: string;
  blocks: { model: number; blob: string; count: number }[];
}

export type CookedModelImpostorBinding =
  | number
  | Readonly<{
      readonly layer: number;
      /** Optional shared whole-tree sphere [cx, cy, cz, r] so multi-part trees switch in lockstep. */
      readonly boundsSphere?: readonly [number, number, number, number];
      /** When true, this part exits VG on switch without drawing a duplicate billboard. */
      readonly follower?: boolean;
      /** Diagnostic/comparison override: always renders this model as an Octahedral Impostor when impostors are enabled. */
      readonly forceImpostor?: boolean;
      /** Diagnostic/comparison override: keeps 100% 3D geometry & shadows while retaining 16^3 canopy volume AO. */
      readonly disableImpostorSwitch?: boolean;
    }>;

/** CPU source/activation handle. Cells publish existing InstanceSets, never a
 * second world or GPU owner. prepare/render/releaseScene remain Renderer work.
 * Attachments retain image/source lifetimes until their last device consumer. */
export class AssetReleaseScene {
  readonly #abort = new AbortController();
  readonly #images = new Map<string, ImageTextureSource>();
  readonly #imageLoads = new Map<string, Promise<ImageTextureSource>>();
  readonly #materialLoads = new Map<number, Promise<StandardMaterial>>();
  readonly #materialInstances = new Map<number, StandardMaterial>();
  readonly #materialUsers = new Map<number, number>();
  readonly #imageUsers = new Map<string, number>();
  readonly #imageCharges = new Map<string, number>();
  #imageMetadataBytes = 0;
  readonly #models = new Map<number, Promise<ModelAsset>>();
  readonly #modelUsers = new Map<number, number>();
  readonly #retirements = new Set<Promise<void>>();
  readonly #retirementErrors: unknown[] = [];
  #closing: Promise<void> | undefined;
  #metadataBytes = 0;
  #modelDirectoryBytes = 0;
  readonly #geometry = new Map<string, GeometryMetadataEntry>();
  readonly #active = new Map<
    string,
    {
      scene: Scene;
      sets: InstanceSet[];
      ids: Uint32Array[];
      runtimeIds: Float64Array[];
      models: number[];
      blocks: number[];
    }
  >();
  readonly #epochs = new Map<string, number>();
  readonly #activeIds = new Set<number>();
  readonly #loading = new Map<string, Promise<void>>();
  // Authenticated cell directories are immutable for this release. Bound the
  // cache by bytes; aborted reads never become a shared pending cache entry.
  readonly #cellDirectories = new Map<string, { value: CellProduct; bytes: number }>();
  #cellDirectoryBytes = 0;
  #closed = false;
  #startup: ReleaseStartupPlan | undefined;
  #startupPlanning = false;
  #prewarmed: { readonly key: string; readonly promise: Promise<ReleaseStartupPlan> } | undefined;
  #onMaterial?: (material: StandardMaterial, materialIndex: number) => void;
  #impostorByModel?: ReadonlyMap<number, CookedModelImpostorBinding>;
  private constructor(
    readonly release: AssetRelease,
    readonly product: SceneProduct,
    readonly materialProduct: MaterialProduct,
    private readonly geometryMetadataLimit: number,
    private readonly activePlacementCapacity: number
  ) {}
  get materials(): readonly StandardMaterial[] {
    return [...this.#materialInstances].sort(([a], [b]) => a - b).map(([, material]) => material);
  }

  /**
   * Authenticates and instantiates prebaked StandardMaterials (and their offline
   * ImageTextureSource dependencies) directly from this release's MaterialProduct,
   * using the startup index + coalesced HTTP Range batching when available.
   * Lifetime remains owned by this AssetReleaseScene until `close()`.
   */
  async loadMaterials(
    indices?: readonly number[],
    signal?: AbortSignal
  ): Promise<readonly StandardMaterial[]> {
    if (this.#closed) {
      throw new Error("Asset release scene is closed");
    }
    const combined = AbortSignal.any([this.#abort.signal, ...(signal ? [signal] : [])]);
    combined.throwIfAborted();
    const selected =
      indices === undefined
        ? this.materialProduct.instances.map((_, index) => index)
        : [...indices];
    for (const index of selected) {
      if (!Number.isInteger(index) || index < 0 || index >= this.materialProduct.instances.length) {
        throw new RangeError(`Material index ${index} is out of range`);
      }
    }
    if (this.release.root.startup && !this.#startup && !this.#startupPlanning) {
      if (this.product.cellPages.length === 0) {
        await this.#prepareStandaloneStartup(combined);
      } else {
        await this.prepareStartup(new Array(24).fill(0), 0, combined);
      }
      combined.throwIfAborted();
    }
    const imageIds = new Set<string>();
    for (const index of selected) {
      const instance = this.materialProduct.instances[index]!;
      const table = this.materialProduct.bindings[instance.bindings];
      if (!table) throw new Error("Material binding table missing");
      for (const binding of table) {
        if (binding.image !== null) {
          if (!this.product.images.includes(binding.image)) {
            throw new Error("Material references an undeclared scene image");
          }
          imageIds.add(binding.image);
        }
      }
    }
    const missing = [...imageIds].filter((id) => !this.#images.has(id) && !this.#imageLoads.has(id));
    if (missing.length > 0) {
      const payloadIds: string[] = [];
      for (let at = 0; at < missing.length; at += 64) {
        const batch = missing.slice(at, at + 64);
        const blobs = await this.release.readMany(batch, combined);
        combined.throwIfAborted();
        for (const id of batch) {
          if (this.#images.has(id)) continue;
          const bytes = blobs.get(id);
          if (!bytes) throw new Error("Release image product blob missing");
          const charge = bytes.byteLength * 12;
          if (this.#imageMetadataBytes + charge > 64 * 1024 ** 2) {
            throw new RangeError(
              "Release Image CPU metadata exceeds 64MiB; reduce active image working set"
            );
          }
          this.#imageMetadataBytes += charge;
          this.#imageCharges.set(id, charge);
          try {
            const directory = readImageTextureDirectory(bytes);
            const itemHashes = directory.items.map((item) => item.sha256);
            const locations = await this.release.locations(itemHashes, combined);
            combined.throwIfAborted();
            const source = ImageTextureSource.fromDirectory(id, this.release.url, directory, locations);
            if (this.#startup) source.setRangeReader(this.release.readRange);
            if (this.release.observeAccess) source.observeAccess(this.release.observeAccess);
            this.#images.set(id, source);
            this.#imageLoads.set(id, Promise.resolve(source));
            const promotedSmallBc =
              directory.width <= 1024 &&
              directory.height <= 1024 &&
              directory.items.length > 0 &&
              directory.items.every((item) => item.kind === "bc-page");
            for (const item of directory.items) {
              if (directory.planes[item.plane]?.mode === "resident" || promotedSmallBc) {
                payloadIds.push(item.sha256);
              }
            }
          } catch (error) {
            this.#imageMetadataBytes -= charge;
            this.#imageCharges.delete(id);
            throw error;
          }
        }
      }
      if (this.#startup && payloadIds.length > 0) {
        this.release.prioritizeStartup(payloadIds);
      }
    }
    return await Promise.all(selected.map((index) => this.#material(index)));
  }

  /** Overlaps startup index parsing, locator installation, and startup dependency
   * prefetch with caller-side GPU initialization. Adopted transparently by
   * `attachForRendering()` when called with the same frustum. */
  prewarmStartup(
    frustum: readonly number[],
    marginMeters = 2,
    signal?: AbortSignal
  ): Promise<ReleaseStartupPlan> {
    if (this.#closed || !this.release.root.startup) {
      return Promise.reject(new Error("Startup prewarm requires a live release scene with startup index"));
    }
    const key = `${marginMeters}:${frustum.join(",")}`;
    if (this.#prewarmed !== undefined && this.#prewarmed.key === key) {
      return this.#prewarmed.promise;
    }
    const promise = (async (): Promise<ReleaseStartupPlan> => {
      const plan = await this.prepareStartup(frustum, marginMeters, signal);
      await this.release.prefetchStartup(plan.dependencies, signal);
      return plan;
    })();
    this.#prewarmed = { key, promise };
    void promise.catch(() => {
      if (this.#prewarmed?.promise === promise) {
        this.#prewarmed = undefined;
      }
    });
    return promise;
  }

  /** Opt-in immutable startup index. Hash, parsing and conservative block selection run
   * in the cooked worker; CPU locator installation yields in 3ms slices. Rejects an
   * absent/invalid index, cancellation, closure or repeated preparation. No GPU owner
   * is created. Closing this scene cancels its release and shared range transport. */
  async #prepareStandaloneStartup(signal?: AbortSignal): Promise<ReleaseStartupPlan> {
    if (this.#closed || this.#startup || this.#startupPlanning) {
      throw new Error("Startup planning requires a new live release scene");
    }
    this.#startupPlanning = true;
    try {
      const combined = AbortSignal.any([this.#abort.signal, ...(signal ? [signal] : [])]);
      const bytes = await this.release.startupIndexBytes(combined);
      if ((await imageTextureHash(bytes)) !== this.release.root.startup!.id) {
        throw new Error("Release startup index hash mismatch");
      }
      const plan = planReleaseStartup(
        JSON.parse(new TextDecoder().decode(bytes)),
        new Array(24).fill(0),
        0
      );
      if (plan.scene !== this.release.root.scene) {
        throw new Error("Startup receipt scene mismatch");
      }
      combined.throwIfAborted();
      await this.release.installStartupLocations(plan.locations);
      this.#startup = plan;
      return plan;
    } finally {
      this.#startupPlanning = false;
    }
  }

  async prepareStartup(
    frustum: readonly number[],
    marginMeters = 2,
    signal?: AbortSignal
  ): Promise<ReleaseStartupPlan> {
    if (this.#closed || this.#startup || this.#startupPlanning)
      throw new Error("Startup planning requires a new live release scene");
    this.#startupPlanning = true;
    try {
      const combined = AbortSignal.any([this.#abort.signal, ...(signal ? [signal] : [])]);
      const bytes = await this.release.startupIndexBytes(combined);
      const plan = await cookedAssetPreparation().planStartup(
        bytes,
        this.release.root.startup!.id,
        this.release.root.scene,
        frustum,
        marginMeters,
        combined
      );
      combined.throwIfAborted();
      await this.release.installStartupLocations(plan.locations);
      this.release.prioritizeStartup([...plan.dependencies, ...plan.payloadDependencies]);
      this.#startup = plan;
      return plan;
    } finally {
      this.#startupPlanning = false;
    }
  }

  startupEvidence() {
    return this.#startup
      ? {
          totalBlocks: this.#startup.totalBlocks,
          selectedBlocks: this.#startup.selectedBlocks,
          dependencies: this.#startup.dependencies.length,
          payloadDependencies: this.#startup.payloadDependencies.length,
          ...this.release.evidence()
        }
      : null;
  }

  static async open(
    url: string,
    signal?: AbortSignal,
    observeAccess?: AssetAccessObserver,
    options: AssetReleaseSceneOptions = {}
  ): Promise<AssetReleaseScene> {
    const metadataLimit = options.geometryMetadataBytes ?? 64 * 1024 ** 2;
    const activePlacementCapacity = options.activePlacementCapacity ?? 1_048_576;
    if (!Number.isSafeInteger(activePlacementCapacity) || activePlacementCapacity < 1 || activePlacementCapacity > 0xfffffffe) {
      throw new RangeError("Release active placement capacity must be a positive u32 count");
    }
    if (!Number.isSafeInteger(metadataLimit) || metadataLimit < 1 || metadataLimit > 8 * 1024 ** 3) {
      throw new RangeError("Release geometry CPU metadata budget must be in 1 byte..8 GiB");
    }
    const release = await AssetRelease.open(url, signal, observeAccess, {
      locatorCacheBytes: options.locatorCacheBytes,
      rangeConcurrency: options.rangeConcurrency ?? 24
    });
    // Begin downloading the 2.8 MB startup index in parallel with scene/material JSON.
    release.prefetchStartupIndex();
    try {
      const scene = await release.json<SceneProduct>(release.root.scene, 8 * 1024 ** 2, signal);
      if (
        scene.schema !== "eengine-scene-product-v1" ||
        !Array.isArray(scene.models) ||
        scene.models.length > 65536 ||
        !Array.isArray(scene.images) ||
        scene.images.length > 65536 ||
        !Array.isArray(scene.cellPages) ||
        scene.cellPages.length > 4096 ||
        !Number.isSafeInteger(scene.placements) ||
        scene.placements < 0 ||
        scene.placements > 0xfffffffe
      )
        throw new Error("Invalid scene product domain/capacity");
      const material = await release.json<MaterialProduct>(scene.material, 8 * 1024 ** 2, signal);
      if (material.schema !== "eengine-material-product-v1" || material.instances.length > 65536)
        throw new Error("Invalid Material Product");
      return new AssetReleaseScene(release, scene, material, metadataLimit, activePlacementCapacity);
    } catch (error) {
      release.close();
      throw error;
    }
  }

  async #material(index: number): Promise<StandardMaterial> {
    this.#materialUsers.set(index, (this.#materialUsers.get(index) ?? 0) + 1);
    let pending = this.#materialLoads.get(index);
    if (!pending) {
      pending = (async () => {
        const instance = this.materialProduct.instances[index];
        if (!instance) throw new Error("Model material index is out of range");
        const table = this.materialProduct.bindings[instance.bindings];
        if (!table) throw new Error("Material binding table missing");
        const ids = [...new Set(table.flatMap((binding) => (binding.image === null ? [] : [binding.image])))];
        if (ids.some((id) => !this.product.images.includes(id)))
          throw new Error("Material references an undeclared scene image");
        for (const id of ids) this.#imageUsers.set(id, (this.#imageUsers.get(id) ?? 0) + 1);
        try {
          await Promise.all(
            ids.map((id) => {
              let image = this.#imageLoads.get(id);
              if (!image) {
                image = (async () => {
                  const location = await this.release.location(id, this.#abort.signal);
                  const charge = location.bytes * 12;
                  if (this.#imageMetadataBytes + charge > 64 * 1024 ** 2)
                    throw new RangeError(
                      "Release Image CPU metadata exceeds 64MiB; reduce active image working set"
                    );
                  this.#imageMetadataBytes += charge;
                  this.#imageCharges.set(id, charge);
                  try {
                    const directory = readImageTextureDirectory(
                      await this.release.read(id, 8 * 1024 ** 2, this.#abort.signal)
                    );
                    const locations = await this.release.locations(
                      directory.items.map((item) => item.sha256),
                      this.#abort.signal
                    );
                    this.#abort.signal.throwIfAborted();
                    const source = ImageTextureSource.fromDirectory(id, this.release.url, directory, locations);
                    if (this.#startup) source.setRangeReader(this.release.readRange);
                    if (this.release.observeAccess) source.observeAccess(this.release.observeAccess);
                    this.#images.set(id, source);
                    return source;
                  } catch (error) {
                    this.#imageMetadataBytes -= charge;
                    this.#imageCharges.delete(id);
                    throw error;
                  }
                })();
                this.#imageLoads.set(id, image);
                const owned = image;
                void image.catch(() => {
                  if (this.#imageLoads.get(id) === owned) this.#imageLoads.delete(id);
                });
              }
              return image;
            })
          );
          const material = instantiateMaterialProduct(this.materialProduct, this.#images, [index])[0]!;
          this.#onMaterial?.(material, index);
          this.#materialInstances.set(index, material);
          return material;
        } catch (error) {
          this.#releaseImages(ids);
          throw error;
        }
      })();
      this.#materialLoads.set(index, pending);
      const owned = pending;
      void pending.catch(() => {
        if (this.#materialLoads.get(index) === owned) this.#materialLoads.delete(index);
      });
    }
    try {
      return await pending;
    } catch (error) {
      const users = (this.#materialUsers.get(index) ?? 1) - 1;
      if (users) this.#materialUsers.set(index, users);
      else this.#materialUsers.delete(index);
      throw error;
    }
  }

  #releaseImages(ids: readonly string[]): void {
    for (const id of ids) {
      const users = (this.#imageUsers.get(id) ?? 1) - 1;
      if (users) this.#imageUsers.set(id, users);
      else {
        this.#imageUsers.delete(id);
        this.#images.get(id)?.close();
        this.#images.delete(id);
        this.#imageLoads.delete(id);
        this.#imageMetadataBytes -= this.#imageCharges.get(id) ?? 0;
        this.#imageCharges.delete(id);
      }
    }
  }

  #releaseMaterial(index: number): void {
    const users = (this.#materialUsers.get(index) ?? 1) - 1;
    if (users) {
      this.#materialUsers.set(index, users);
      return;
    }
    this.#materialUsers.delete(index);
    this.#materialInstances.delete(index);
    this.#materialLoads.delete(index);
    const instance = this.materialProduct.instances[index]!;
    this.#releaseImages([
      ...new Set(
        this.materialProduct.bindings[instance.bindings]!.flatMap((binding) =>
          binding.image === null ? [] : [binding.image]
        )
      )
    ]);
  }

  #acquireGeometry(id: string): { ready: Promise<PreparedReleaseGeometry>; release(): void } {
    let entry = this.#geometry.get(id);
    if (!entry) {
      const controller = new AbortController();
      const combined = AbortSignal.any([controller.signal, this.#abort.signal]);
      const owned: GeometryMetadataEntry = {
        controller,
        users: 0,
        charge: 0,
        ready: Promise.resolve(undefined as unknown as PreparedReleaseGeometry)
      };
      owned.ready = (async () => {
        try {
          const product = await this.release.json<GeometryProduct>(id, 8 * 1024 ** 2, combined);
          if (
            product.schema !== "eengine-geometry-release-v1" ||
            !Array.isArray(product.pages) ||
            (product.meshSdf !== undefined && !Array.isArray(product.meshSdf)) ||
            (product.opacityMicromaps !== undefined && !Array.isArray(product.opacityMicromaps)) ||
            (product.opacityMicromapBindings !== undefined &&
              (product.opacityMicromaps === undefined || !Array.isArray(product.opacityMicromapBindings)))
          )
            throw new Error("Invalid geometry release product");
          const location = await this.release.location(product.metadata, combined);
          const charge = location.bytes * 12;
          if (this.#metadataBytes + this.#modelDirectoryBytes + charge > this.geometryMetadataLimit)
            throw new RangeError("Release Geometry CPU metadata exceeds configured admission budget");
          owned.charge = charge;
          this.#metadataBytes += charge;
          const bytes = await this.release.read(product.metadata, 64 * 1024 ** 2, combined);
          const pack = await cookedAssetPreparation().openGeometryMetadata(bytes, combined);
          combined.throwIfAborted();
          const actual =
            geometryAnalysisResidentBytes(pack.descriptor) +
            4096 +
            pack.assets.length * 256 +
            pack.groups.length * 128 +
            pack.pages.length * 512 +
            pack.vertexFormats.length * 128;
          if (this.#metadataBytes + this.#modelDirectoryBytes - charge + actual > this.geometryMetadataLimit)
            throw new RangeError("Release Geometry derived CPU metadata exceeds configured budget");
          this.#metadataBytes += actual - charge;
          owned.charge = actual;
          const sdfIds = product.meshSdf ?? [];
          const sdfPages = pack.meshSdf?.pages ?? [];
          if (
            pack.header.productId !== product.productId ||
            product.pages.length !== pack.pages.length ||
            product.pages.some(
              (page, index) =>
                page.geometry !== pack.pages[index]!.geometry.blobId ||
                page.query !== pack.pages[index]!.query.blobId
            ) ||
            sdfIds.length !== sdfPages.length ||
            sdfIds.some((id, index) => id !== sdfPages[index]!.blobId)
          )
            throw new Error("Geometry release/Native descriptor identity mismatch");
          const masks = preparedGeometryAnalysis(pack.descriptor)!.attributeMasks;
          const profiles = Object.freeze(
            Array.from(masks, (mask) =>
              Object.freeze({
                hasNormal: true,
                hasTangent: !!(mask & 4),
                hasUv0: !!(mask & 8),
                hasUv1: !!(mask & 16),
                hasUv2: false,
                hasAuthoredVertexColor: !!(mask & 32)
              })
            )
          );
          let opacityMicromaps: readonly (SparseOpacityMicromapN3 | undefined)[] | undefined;
          if (product.opacityMicromaps !== undefined) {
            if (
              product.opacityMicromaps.length !== pack.assets.length ||
              !product.opacityMicromaps.some((entry) => entry !== null)
            ) {
              throw new Error(
                `Geometry release SW-OMM slot count (${product.opacityMicromaps.length}) disagrees with pack assets (${pack.assets.length})`
              );
            }
            if (
              !Array.isArray(product.opacityMicromapBindings) ||
              product.opacityMicromapBindings.length !== pack.assets.length
            ) {
              throw new Error("Geometry release SW-OMM sidecars lack matching opacityMicromapBindings");
            }
            const v7BlobIds = new Set<string>([
              product.metadata,
              ...product.pages.flatMap((page) => [page.geometry, page.query]),
              ...(product.meshSdf ?? [])
            ]);
            const decodedOmms: (SparseOpacityMicromapN3 | undefined)[] = new Array(pack.assets.length);
            for (let oi = 0; oi < pack.assets.length; oi++) {
              const ommId = product.opacityMicromaps[oi];
              const bindingRaw = product.opacityMicromapBindings[oi];
              if (ommId === null) {
                if (bindingRaw !== null) {
                  throw new Error(`Geometry release SW-OMM binding[${oi}] must be null when sidecar is null`);
                }
                continue;
              }
              if (typeof ommId !== "string" || ommId.length === 0 || v7BlobIds.has(ommId)) {
                throw new Error(`Geometry release SW-OMM[${oi}] references an invalid or V7 page blob`);
              }
              const ommLoc = await this.release.location(ommId, combined);
              combined.throwIfAborted();
              if (ommLoc.kind !== "sw-omm-n3") {
                throw new Error(
                  `Geometry release SW-OMM[${oi}] has unexpected blob kind '${ommLoc.kind}' (V7 pages cannot masquerade as release sidecars)`
                );
              }
              const asset = pack.assets[oi]!;
              const binding = validateReleaseOpacityMicromapBinding(bindingRaw, {
                productId: pack.header.productId,
                assetIndex: oi,
                assetId: asset.assetId,
                sourceTriangleCount: asset.sourceTriangleCount,
                attributeMask: masks[oi]
              });
              const raw = await this.release.read(ommId, 16 * 1024 ** 2, combined);
              combined.throwIfAborted();
              decodedOmms[oi] = decodeSparseOpacityMicromapN3Strict(raw, {
                expectedTriangleCount: asset.sourceTriangleCount,
                binding
              });
            }
            opacityMicromaps = Object.freeze(decodedOmms);
          }
          return { product, pack, profiles, ...(opacityMicromaps !== undefined ? { opacityMicromaps } : {}) };
        } catch (error) {
          if (owned.charge) {
            this.#metadataBytes -= owned.charge;
            owned.charge = 0;
          }
          if (this.#geometry.get(id) === owned) this.#geometry.delete(id);
          throw error;
        }
      })();
      void owned.ready.catch(() => undefined);
      this.#geometry.set(id, owned);
      entry = owned;
    }
    const owned = entry;
    owned.users++;
    let released = false;
    return {
      ready: owned.ready,
      release: () => {
        if (released) return;
        released = true;
        if (--owned.users !== 0) return;
        owned.controller.abort(new Error("Last model metadata reader retired"));
        if (this.#geometry.get(id) === owned) this.#geometry.delete(id);
        this.#metadataBytes -= owned.charge;
        owned.charge = 0;
      }
    };
  }

  async *cells(signal?: AbortSignal): AsyncGenerator<CellEntry> {
    let count = 0;
    for (const id of this.product.cellPages) {
      const entries = await this.release.json<CellEntry[]>(id, 256 * 1024, signal);
      if (!Array.isArray(entries) || entries.length > 256)
        throw new Error("Cell directory page capacity exceeded");
      for (const entry of entries) {
        if (
          typeof entry.key !== "string" ||
          !Number.isSafeInteger(entry.count) ||
          entry.count < 1 ||
          entry.count > this.product.placements
        )
          throw new Error("Invalid cell directory entry");
        count++;
        yield entry;
      }
    }
    if (count !== this.product.cellCount) throw new Error("Cell directory count mismatch");
  }

  async #model(
    index: number,
    signal: AbortSignal,
    modelProducts: ReadonlyMap<string, Uint8Array>
  ): Promise<ModelAsset> {
    if (!Number.isInteger(index) || !this.product.models[index])
      throw new Error("Cell references an undeclared model");
    let pending = this.#models.get(index);
    if (!pending) {
      pending = (async () => {
        const bytes = modelProducts.get(this.product.models[index]!);
        if (!bytes || bytes.length > 256 * 1024)
          throw new RangeError("Model Product is unavailable or exceeds read budget");
        const model = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as ModelProduct;
        if (
          model.schema !== "eengine-model-product-v2" ||
          !Array.isArray(model.materials) ||
          !model.materials.length ||
          model.materials.length > 8 ||
          model.materials.some(
            (index) => !Number.isInteger(index) || index < 0 || !this.materialProduct.instances[index]
          ) ||
          !Array.isArray(model.domains) ||
          !model.domains.length ||
          model.domains.length > 8 ||
          model.domains.some(
            (domain) =>
              !Number.isSafeInteger(domain.asset) ||
              domain.asset < 0 ||
              !Number.isInteger(domain.slot) ||
              domain.slot < 0 ||
              domain.slot >= model.materials.length ||
              !Number.isSafeInteger(domain.source) ||
              domain.source < 0 ||
              domain.source >= 0xffffffff
          )
        )
          throw new Error("Invalid Model Product binding");
        const charge = bytes.byteLength * 4 + model.domains.length * 512 + 4096;
        if (this.#metadataBytes + this.#modelDirectoryBytes + charge > this.geometryMetadataLimit)
          throw new RangeError("Release lightweight model directory exceeds configured CPU budget");
        const rawImpostor = this.#impostorByModel?.get(index);
        const impostorLayer = typeof rawImpostor === "number" ? rawImpostor : rawImpostor?.layer;
        const impostorBoundsSphere = typeof rawImpostor === "object" ? rawImpostor.boundsSphere : undefined;
        const impostorFollower = typeof rawImpostor === "object" ? rawImpostor.follower : undefined;
        const impostorForce = typeof rawImpostor === "object" ? rawImpostor.forceImpostor : undefined;
        const impostorDisableSwitch = typeof rawImpostor === "object" ? rawImpostor.disableImpostorSwitch : undefined;
        const definition = new ModelDefinition({
          nodes: [{ id: 0, parentId: null, localMatrix: mat4Identity() }],
          primitives: model.domains.map((domain) => ({
            nodeId: 0,
            geometryIndex: domain.asset,
            materialSlot: domain.slot,
            flags: 7,
            sourcePrimitive: domain.source,
            ...(domain.boundsSphere ? { boundsSphere: domain.boundsSphere } : {}),
            ...(impostorLayer !== undefined ? { impostorLayer } : {}),
            ...(impostorBoundsSphere !== undefined ? { impostorBoundsSphere } : {}),
            ...(impostorFollower ? { impostorFollower: true } : {}),
            ...(impostorForce ? { impostorForce: true } : {}),
            ...(impostorDisableSwitch ? { impostorDisableSwitch: true } : {})
          })),
          materials: model.materials.map((index, slot) => {
            const instance = this.materialProduct.instances[index]!;
            const material = this.materialProduct.definitions[instance.definition];
            if (!material) throw new Error("Model lightweight material definition is missing");
            return {
              materialIndex: slot,
              alphaMode: material.alphaMode === 1 ? "MASK" : material.alphaMode === 2 ? "BLEND" : "OPAQUE",
              doubleSided: material.side === 1,
              baseColorFactor: [1, 1, 1, 1],
              metallicFactor: 1,
              roughnessFactor: 1,
              emissiveFactor: [0, 0, 0],
              alphaCutoff: instance.alphaCutoff,
              unlit: material.unlit
            };
          })
        });
        const appearances = new WeakMap<
          GeometryProductDescriptorV1,
          {
            materials: readonly StandardMaterial[];
            profiles: readonly import("../gpu/GpuRenderWorld.js").VirtualGeometryGeometryProfile[];
            opacityMicromaps?: readonly (SparseOpacityMicromapN3 | undefined)[];
          }
        >();
        const createTask = (): import("../assets/ModelAsset.js").ModelProductTask => {
          const controller = new AbortController();
          let geometry: { ready: Promise<PreparedReleaseGeometry>; release(): void } | undefined;
          const acquiredMaterials: number[] = [];
          const materialReads: Promise<StandardMaterial>[] = [];
          let stopped = false;
          const owner = this;
          const provider = {
            async *revisions(sourceSignal?: AbortSignal): AsyncIterable<GeometryProductRevisionSourceV1> {
              const combined = AbortSignal.any([
                controller.signal,
                owner.#abort.signal,
                ...(sourceSignal ? [sourceSignal] : [])
              ]);
              combined.throwIfAborted();
              geometry = owner.#acquireGeometry(model.geometry);
              const materialPreparation = (async () => {
                const materials: StandardMaterial[] = [];
                for (const index of model.materials) {
                  combined.throwIfAborted();
                  const read = owner.#material(index).then((material) => {
                    acquiredMaterials.push(index);
                    return material;
                  });
                  materialReads.push(read);
                  materials.push(await read);
                }
                return materials;
              })();
              let prepared: [PreparedReleaseGeometry, StandardMaterial[]];
              try {
                prepared = await Promise.all([geometry.ready, materialPreparation]);
              } catch (error) {
                controller.abort(error);
                geometry.release();
                await Promise.allSettled([materialPreparation]);
                throw error;
              }
              const [{ product, pack, profiles, opacityMicromaps }, materials] = prepared;
              combined.throwIfAborted();
              if (
                model.domains.some((domain) => domain.asset >= pack.assets.length) ||
                new Set(model.domains.map((domain) => domain.asset)).size !== model.domains.length ||
                new Set(model.domains.map((domain) => domain.source)).size !== model.domains.length
              )
                throw new Error("Model prototype dictionary is incomplete or duplicated");
              const descriptor = pack.descriptor,
                preparation = cookedAssetPreparation();
              const pagesProvider = {
                async *revisions(sourceSignal?: AbortSignal) {
                  const session = preparation.openSession(),
                    controller = new AbortController();
                  if (owner.#startup) preparation.setRangeReader(session, owner.release.readRange);
                  const registration: CookedGeometryRegistration = {
                    descriptor,
                    pages: pack.pages,
                    groups: pack.groups,
                    formats: pack.vertexFormats,
                    url: owner.release.url,
                    init: {},
                    verifyPageSha256: true
                  };
                  let released = false;
                  const source: GeometryProductRevisionSourceV1 = {
                    descriptor,
                    replayable: true,
                    // Known synchronously once the locator page is cached; the
                    // scheduler reads shard neighbours of other Models together.
                    pageLocality: (id) => {
                      const page = product.pages[id];
                      const location = page ? owner.release.peekLocation(page.geometry) : undefined;
                      return location
                        ? { key: location.uri, offset: Number(location.offset), bytes: location.bytes }
                        : undefined;
                    },
                    readPage: async (id, readSignal, priority, purpose) =>
                      (await source.readPages!([id], readSignal, priority, purpose))[0]!,
                    // GI P2-2: SDF pages are separate Release blobs, listed in pack order.
                    openMeshSdf: async (sdfSignal) => {
                      if (released) throw new Error("Geometry source released");
                      const section = pack.meshSdf;
                      if (section === null) return null;
                      const ids = product.meshSdf ?? [];
                      return meshSdfSourceFromBlobsV1(section, (page, block, readSignal) => {
                        const id = ids[page];
                        if (id === undefined || released) throw new Error("Geometry source released/undeclared SDF page");
                        return owner.release.read(
                          id,
                          block.encodedBytes,
                          AbortSignal.any([
                            controller.signal,
                            owner.#abort.signal,
                            ...(sdfSignal ? [sdfSignal] : []),
                            ...(readSignal ? [readSignal] : [])
                          ])
                        );
                      });
                    },
                    readPages: async (ids, readSignal, priority = 0, purpose = "query") => {
                      if (released || ids.length > 64)
                        throw new Error("Geometry source released/batch too large");
                      const combined = AbortSignal.any([
                        controller.signal,
                        owner.#abort.signal,
                        ...(sourceSignal ? [sourceSignal] : []),
                        ...(readSignal ? [readSignal] : [])
                      ]);
                      const requested = Array.from(ids, (id) => {
                        const page = product.pages[id];
                        if (!page) {
                          throw new Error("Undeclared geometry page");
                        }
                        return { id, page };
                      });
                      const references = requested.flatMap(({ page }) =>
                        purpose === "render" ? [page.geometry] : [page.geometry, page.query]
                      );
                      const resolved = await owner.release.locations(references, combined);
                      const locations: NonNullable<CookedRangeSpan["locations"]>[number][] = [];
                      for (const { id, page } of requested) {
                        const g = resolved.get(page.geometry)!;
                        if (purpose === "render") {
                          locations.push({ pageId: id, url: g.uri, offset: g.offset, bytes: g.bytes });
                          continue;
                        }
                        const q = resolved.get(page.query)!;
                        const adjacent =
                          g.uri === q.uri && BigInt(g.offset) + BigInt(g.bytes) === BigInt(q.offset);
                        locations.push({
                          pageId: id,
                          url: g.uri,
                          offset: g.offset,
                          bytes: g.bytes + q.bytes,
                          ...(adjacent
                            ? {}
                            : { queryUrl: q.uri, queryOffset: q.offset, geometryBytes: g.bytes })
                        });
                      }
                      const startedMs = owner.release.observeAccess ? performance.now() : 0;
                      const decoded = await preparation.readGeometry(
                        session,
                        registration,
                        ids,
                        combined,
                        priority,
                        locations,
                        purpose
                      );
                      if (owner.release.observeAccess)
                        for (const location of locations) {
                          const page = product.pages[location.pageId]!;
                          owner.release.observeAccess({
                            ids: purpose === "query" ? [page.geometry, page.query] : [page.geometry],
                            kind: purpose === "query" ? "geometry-query" : "geometry",
                            priority,
                            cacheHit: false,
                            bytes: location.bytes,
                            usefulBytes: location.bytes,
                            ranges: location.queryUrl ? 2 : 1,
                            accessUnit: `${product.productId}/${location.pageId}`,
                            page: location.pageId,
                            startedMs,
                            completedMs: performance.now()
                          });
                        }
                      return decoded;
                    },
                    release() {
                      if (!released) {
                        released = true;
                        controller.abort();
                        preparation.closeSession(session);
                      }
                    }
                  };
                  yield source;
                }
              };

              combined.throwIfAborted();
              appearances.set(descriptor, {
                materials,
                profiles,
                ...(opacityMicromaps !== undefined ? { opacityMicromaps } : {})
              });
              yield* pagesProvider.revisions(combined);
            }
          };
          return {
            provider,
            finish: async () => {},
            release: async () => {
              if (stopped) return;
              stopped = true;
              controller.abort(new Error("Model metadata task retired"));
              geometry?.release();
              await Promise.allSettled(materialReads);
              for (const index of acquiredMaterials) owner.#releaseMaterial(index);
            }
          };
        };
        const asset = ModelAsset.from(definition, {
          store: new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 32 * 1024 ** 2 }),
          // Reusable metadata borrows this loader's already-accounted shared
          // descriptor/analysis. Its small-model default must not reject a
          // legal immutable Product after aggregate admission has succeeded.
          geometryMetadataBytes: this.geometryMetadataLimit,
          task: createTask(),
          recreateTask: createTask,
          mapProduct: async (source) => {
            const appearance = appearances.get(source.descriptor);
            if (!appearance) throw new Error("Model source has no matching prepared appearance");
            return appearance;
          },
          release: () => {
            this.#modelDirectoryBytes -= charge;
          }
        });
        this.#modelDirectoryBytes += charge;
        return asset;
      })();
      this.#models.set(index, pending);
      const owned = pending;
      void pending.catch(() => {
        if (this.#models.get(index) === owned) this.#models.delete(index);
      });
    }
    const model = await pending;
    signal.throwIfAborted();
    return model;
  }

  async activateCell(entry: CellEntry, scene: Scene, signal?: AbortSignal): Promise<void> {
    await this.#activate(entry, entry.key, scene, signal);
  }

  /** Attach complete lightweight authored membership once. Geometry metadata,
   * materials/images and GPU pages are admitted later by Renderer model demand;
   * turning a View never calls this method or edits Scene membership. */
  async attach(scene: Scene, signal?: AbortSignal): Promise<AssetReleaseAttachment> {
    const keys: string[] = [];
    let placements = 0;
    try {
      const waveSize = 8;
      let wave: CellEntry[] = [];
      const flushWave = async () => {
        if (wave.length === 0) {
          return;
        }
        const current = wave;
        wave = [];
        const results = await Promise.allSettled(
          current.map(async (cell) => {
            await this.activateCell(cell, scene, signal);
            return cell;
          })
        );
        for (const res of results) {
          if (res.status === "fulfilled") {
            keys.push(res.value.key);
            placements += res.value.count;
          }
        }
        const failure = results.find((res): res is PromiseRejectedResult => res.status === "rejected");
        if (failure) {
          throw failure.reason;
        }
      };
      for await (const cell of this.cells(signal)) {
        wave.push(cell);
        if (wave.length >= waveSize) {
          await flushWave();
        }
      }
      await flushWave();
      if (placements !== this.product.placements)
        throw new Error("Complete scene directory omitted authored placements");
      let detached = false;
      return Object.freeze({
        cells: keys.length,
        placements,
        detach: () => {
          if (detached) return;
          detached = true;
          for (const key of keys) this.deactivateCell(key);
        }
      });
    } catch (error) {
      for (const key of keys) this.deactivateCell(key);
      throw error;
    }
  }

  /** Attach authored membership, optionally using an authenticated first-view index.
   * The caller owns the attachment and serializes advance/withdrawal. Missing indexes
   * use the normal lightweight directory; model and page admission is still deferred. */
  async attachForRendering(
    scene: Scene, frustum: readonly number[] | undefined, signal: AbortSignal,
    onMaterial?: (material: StandardMaterial, materialIndex: number) => void,
    impostorByModel?: ReadonlyMap<number, CookedModelImpostorBinding>
  ): Promise<ProgressiveReleaseAttachment> {
    if (this.#closed || this.#active.size || this.#loading.size) {
      throw new Error("Progressive attachment requires a new live release scene");
    }
    this.#onMaterial = onMaterial;
    this.#impostorByModel = impostorByModel;
    if (!frustum || !this.release.root.startup) {
      const attachment = await this.attach(scene, signal);
      return {
        remaining: false,
        advance: async () => {},
        detach: () => {
          attachment.detach();
          this.#onMaterial = undefined;
          this.#impostorByModel = undefined;
        }
      };
    }
    let plan: ReleaseStartupPlan;
    let prefetched = false;
    if (this.#prewarmed !== undefined) {
      plan = await this.#prewarmed.promise;
      signal.throwIfAborted();
      prefetched = true;
    } else {
      plan = await this.prepareStartup(frustum, 2, signal);
    }
    const attached: string[] = [];
    const remaining: { cell: CellEntry; blocks: number[]; next: number }[] = [];
    let startupDemandActive = true;
    const detach = () => {
      remaining.length = 0;
      this.#onMaterial = undefined;
      this.#impostorByModel = undefined;
      for (const key of attached.splice(0)) {
        this.deactivateCell(key);
      }
    };
    const runBlockWave = async (
      jobs: readonly { cell: CellEntry; blocks: readonly number[] }[]
    ): Promise<void> => {
      for (let start = 0; start < jobs.length; start += 8) {
        const slice = jobs.slice(start, start + 8);
        const results = await Promise.allSettled(
          slice.map((job) => this.activateCellBlocks(job.cell, job.blocks, scene, signal))
        );
        for (const res of results) {
          if (res.status === "fulfilled") {
            attached.push(res.value);
          }
        }
        const failure = results.find((res): res is PromiseRejectedResult => res.status === "rejected");
        if (failure) {
          throw failure.reason;
        }
      }
    };
    try {
      if (!prefetched) {
        await this.release.prefetchStartup(plan.dependencies, signal);
      }
      const selections = new Map(plan.selected.map(({ cell, blocks }) => [cell, blocks]));
      const startupJobs: { cell: CellEntry; blocks: readonly number[] }[] = [];
      for (const [index, cell] of plan.cells.entries()) {
        const entry = { key: cell.key, count: cell.count, blob: cell.blob, bounds: [...cell.bounds] };
        const selected = plan.selectedBlocks ? selections.get(index) ?? [] : cell.blocks.map(({ index }) => index);
        const wanted = new Set(selected);
        for (let first = 0; first < selected.length; first += 32) {
          startupJobs.push({ cell: entry, blocks: selected.slice(first, first + 32) });
        }
        const blocks = cell.blocks.map(({ index }) => index).filter((block) => !wanted.has(block));
        if (blocks.length) {
          remaining.push({ cell: entry, blocks, next: 0 });
        }
      }
      await runBlockWave(startupJobs);
      return {
        get remaining() { return remaining.length !== 0; },
        finishStartup: () => {
          if (startupDemandActive) {
            startupDemandActive = false;
            this.release.prioritizeStartup([]);
          }
        },
        advance: async () => {
          // Attach up to 512 remaining off-screen blocks per advance (16 x 32-block chunks)
          // in 8-way parallel waves so post-first-frame off-screen membership lands in a single
          // GpuScene mutation without 16 sequential IO round-trips.
          let budget = 512;
          const jobs: { cell: CellEntry; blocks: readonly number[] }[] = [];
          while (budget > 0 && remaining.length > 0) {
            const batch = remaining[0]!;
            const take = Math.min(32, budget, batch.blocks.length - batch.next);
            jobs.push({
              cell: batch.cell,
              blocks: batch.blocks.slice(batch.next, batch.next + take)
            });
            batch.next += take;
            budget -= take;
            if (batch.next >= batch.blocks.length) {
              remaining.shift();
            }
          }
          await runBlockWave(jobs);
        },
        detach
      };
    } catch (error) {
      detach();
      throw error;
    }
  }

  /** Activate an authenticated contiguous block range without admitting the
   * entire cell. The returned key owns the same retirement/placement lifetime
   * as a full cell. Overlapping ranges reject duplicate stable IDs atomically. */
  async activateCellRange(
    entry: CellEntry,
    firstBlock: number,
    blockCount: number,
    scene: Scene,
    signal?: AbortSignal
  ): Promise<string> {
    if (
      !Number.isSafeInteger(firstBlock) ||
      firstBlock < 0 ||
      !Number.isSafeInteger(blockCount) ||
      blockCount < 1 ||
      blockCount > 32
    ) {
      throw new RangeError("Cell activation range must contain 1..32 blocks");
    }
    const key = `${entry.key}/blocks/${firstBlock}/${blockCount}`;
    await this.#activate(entry, key, scene, signal, { firstBlock, blockCount });
    return key;
  }

  /** A visibility-ordered frontier need not be contiguous in the cell. Keep
   * its authenticated reads and scene attachment in one atomic activation. */
  async activateCellBlocks(
    entry: CellEntry,
    blockIndices: readonly number[],
    scene: Scene,
    signal?: AbortSignal
  ): Promise<string> {
    const indices = [...blockIndices].sort((a, b) => a - b);
    if (
      indices.length < 1 ||
      indices.length > 32 ||
      indices.some((value, i) => !Number.isSafeInteger(value) || value < 0 || value === indices[i - 1])
    ) {
      throw new RangeError("Cell activation must select 1..32 distinct block indices");
    }
    const key = `${entry.key}/selected/${indices.join(",")}`;
    await this.#activate(entry, key, scene, signal, indices);
    return key;
  }

  async #cellDirectory(entry: CellEntry, signal: AbortSignal): Promise<CellProduct> {
    let cached = this.#cellDirectories.get(entry.blob);
    if (!cached) {
      const location = await this.release.location(entry.blob, signal);
      const value = await this.release.json<CellProduct>(
        entry.blob,
        1024 * 1024,
        signal,
        this.release.observeAccess ? { cell: entry.key } : undefined
      );
      if (
        value.schema !== "eengine-cell-product-v1" ||
        !Array.isArray(value.blocks) ||
        value.blocks.length > 65536
      ) {
        throw new Error("Invalid cell product directory");
      }
      signal.throwIfAborted();
      // A concurrent successful reader may already have populated this entry.
      cached = this.#cellDirectories.get(entry.blob);
      if (!cached) {
        const bytes = location.bytes * 4;
        while (this.#cellDirectoryBytes + bytes > 8 * 1024 ** 2 && this.#cellDirectories.size) {
          const oldest = this.#cellDirectories.keys().next().value!;
          this.#cellDirectoryBytes -= this.#cellDirectories.get(oldest)!.bytes;
          this.#cellDirectories.delete(oldest);
        }
        cached = { value, bytes };
        this.#cellDirectories.set(entry.blob, cached);
        this.#cellDirectoryBytes += bytes;
      }
    }
    const cell = cached.value;
    if (cell.key !== entry.key || cell.blocks.reduce((sum, block) => sum + block.count, 0) !== entry.count) {
      throw new Error("Cell product domain mismatch");
    }
    this.#cellDirectories.delete(entry.blob);
    this.#cellDirectories.set(entry.blob, cached);
    return cell;
  }

  async #activate(
    entry: CellEntry,
    activationKey: string,
    scene: Scene,
    signal?: AbortSignal,
    range?: { firstBlock: number; blockCount: number } | readonly number[]
  ): Promise<void> {
    if (this.#closed) throw new Error("Release scene closed");
    if (this.#active.has(activationKey) || this.#loading.has(activationKey))
      throw new Error("Cell already active or loading");
    const epoch = (this.#epochs.get(activationKey) ?? 0) + 1;
    this.#epochs.set(activationKey, epoch);
    const pending = (async () => {
      const combined = AbortSignal.any([this.#abort.signal, ...(signal ? [signal] : [])]);
      const cell = await this.#cellDirectory(entry, combined);
      let blocks = cell.blocks;
      let blockIndices = cell.blocks.map((_, index) => index);
      if (range) {
        if ("firstBlock" in range) {
          if (range.firstBlock + range.blockCount > cell.blocks.length) {
            throw new RangeError("Cell activation range escapes the authenticated directory");
          }
          blocks = cell.blocks.slice(range.firstBlock, range.firstBlock + range.blockCount);
          blockIndices = blockIndices.slice(range.firstBlock, range.firstBlock + range.blockCount);
        } else {
          blockIndices = [...range];
          blocks = range.map((index) => {
            const block = cell.blocks[index];
            if (!block) {
              throw new RangeError("Cell activation selection escapes the authenticated directory");
            }
            return block;
          });
        }
      }
      const requestedPlacements = blocks.reduce((sum, block) => sum + block.count, 0);
      if (this.#activeIds.size + requestedPlacements > this.activePlacementCapacity) {
        throw new RangeError("Active cell placement capacity exceeded");
      }
      const sets: InstanceSet[] = [],
        ids: Uint32Array[] = [],
        runtimeIds: Float64Array[] = [],
        models: number[] = [],
        identities = new Set<number>();
      let publishing = false;
      try {
        for (let first = 0; first < blocks.length;) {
          const frontier = blocks.slice(first, first + 32);
          const instanceLocations = await Promise.all(
            frontier.map((block) => this.release.location(block.blob, combined))
          );
          let count = 0,
            instanceBytes = 0;
          for (const location of instanceLocations) {
            if (location.bytes > 512 * 1024) throw new RangeError("Instance block exceeds read budget");
            if (instanceBytes + location.bytes > 8 * 1024 ** 2) break;
            instanceBytes += location.bytes;
            count++;
          }
          const batch = frontier.slice(0, count);
          first += count;
          const modelIds = new Set<string>();
          for (const block of batch) {
            if (!Number.isInteger(block.model) || !this.product.models[block.model]) {
              throw new Error("Cell references an undeclared model");
            }
            if (!this.#models.has(block.model)) {
              modelIds.add(this.product.models[block.model]!);
            }
          }
          const context = this.release.observeAccess ? { cell: entry.key } : undefined;
          const modelLocations = await Promise.all(
            [...modelIds].map((id) => this.release.location(id, combined))
          );
          if (modelLocations.some((location) => location.bytes > 256 * 1024)) {
            throw new RangeError("Model Product exceeds read budget");
          }
          const reads = await Promise.allSettled([
            this.release.readMany(
              batch.map((block) => block.blob),
              combined,
              context
            ),
            this.release.readMany([...modelIds], combined, context)
          ]);
          const payloads = reads[0]!;
          const products = reads[1]!;
          if (payloads.status === "rejected") {
            throw payloads.reason;
          }
          if (products.status === "rejected") {
            throw products.reason;
          }
          const inputs = batch.map((block) => {
            const bytes = payloads.value.get(block.blob)!;
            if (bytes.length > 512 * 1024) {
              throw new RangeError("Instance block exceeds read budget");
            }
            const input = readInstanceProduct(bytes);
            if (input.ids.length !== block.count) {
              throw new Error("Cell instance count mismatch");
            }
            for (const id of input.ids) {
              if (id >= this.product.placements || identities.has(id)) {
                throw new Error("Cell stable identity collision");
              }
              identities.add(id);
            }
            return input;
          });
          // Prepare the complete bounded frontier under the same four IO
          // credits. Drain every shared model reader before rollback releases.
          const pendingModels: Promise<ModelAsset>[] = [];
          for (const block of batch) {
            this.#modelUsers.set(block.model, (this.#modelUsers.get(block.model) ?? 0) + 1);
            models.push(block.model);
            pendingModels.push(this.#model(block.model, combined, products.value));
          }
          const prepared = await Promise.allSettled(pendingModels);
          for (const model of prepared) {
            if (model.status === "rejected") {
              throw model.reason;
            }
          }
          for (let index = 0; index < batch.length; index++) {
            const model = prepared[index]!;
            if (model.status !== "fulfilled") {
              throw new Error("Prepared Model Product is unavailable");
            }
            const set = new InstanceSet(model.value, { maxInstances: 4096 });
            const input = inputs[index]!;
            sets.push(set);
            ids.push(input.ids);
            const runtime=set.addMany(input.matrices,input.flags);
            runtimeIds.push(runtime);
            bindAuthoredEmitterRuntime(this,set,input.ids,runtime,input.matrices);
            if (this.#startup && index % 4 === 3) {
              await new Promise<void>((resolve) => setTimeout(resolve, 0));
              combined.throwIfAborted();
            }
          }
        }
        combined.throwIfAborted();
        if (this.#closed || this.#epochs.get(activationKey) !== epoch)
          throw new Error("Cell activation retired during IO");
        if (
          this.#activeIds.size + identities.size > this.activePlacementCapacity ||
          [...identities].some((id) => this.#activeIds.has(id))
        )
          throw new RangeError("Active cell placement capacity/collision");
        publishing = true;
        for (const id of identities) this.#activeIds.add(id);
        scene.add(...sets);
        this.#active.set(activationKey, { scene, sets, ids, runtimeIds, models, blocks: blockIndices });
      } catch (error) {
        if (publishing) {
          scene.remove(...sets);
          for (const id of identities) this.#activeIds.delete(id);
        }
        for (const set of sets) set.dispose();
        for (const model of models) this.#releaseModel(model);
        throw error;
      }
    })();
    this.#loading.set(activationKey, pending);
    try {
      await pending;
    } finally {
      if (this.#loading.get(activationKey) === pending) this.#loading.delete(activationKey);
    }
  }
  deactivateCell(key: string): void {
    this.#epochs.set(key, (this.#epochs.get(key) ?? 0) + 1);
    const active = this.#active.get(key);
    if (active) {
      active.scene.remove(...active.sets);
      for (const ids of active.ids) for (const id of ids) this.#activeIds.delete(id);
      for (const set of active.sets) set.dispose();
      for (const model of active.models) this.#releaseModel(model);
      this.#active.delete(key);
    }
  }

  /** Retire individual members of an IO batch without keeping unrelated
   * model metadata alive or changing surviving placement identities. */
  deactivateCellBlocks(key: string, blockIndices: readonly number[]): void {
    const active = this.#active.get(key);
    if (!active) {
      return;
    }
    const removed = new Set(blockIndices);
    if (
      removed.size !== blockIndices.length ||
      blockIndices.some((index) => !active.blocks.includes(index))
    ) {
      throw new RangeError("Cannot retire an undeclared or duplicate active block");
    }
    for (let i = active.blocks.length - 1; i >= 0; i--) {
      if (!removed.has(active.blocks[i]!)) {
        continue;
      }
      const set = active.sets[i]!;
      active.scene.remove(set);
      for (const id of active.ids[i]!) {
        this.#activeIds.delete(id);
      }
      set.dispose();
      this.#releaseModel(active.models[i]!);
      active.blocks.splice(i, 1);
      active.sets.splice(i, 1);
      active.ids.splice(i, 1);
      active.runtimeIds.splice(i, 1);
      active.models.splice(i, 1);
    }
    if (!active.blocks.length) {
      this.#active.delete(key);
      this.#epochs.set(key, (this.#epochs.get(key) ?? 0) + 1);
    }
  }
  #releaseModel(index: number): void {
    const users = (this.#modelUsers.get(index) ?? 1) - 1;
    if (users) {
      this.#modelUsers.set(index, users);
      return;
    }
    this.#modelUsers.delete(index);
    const pending = this.#models.get(index);
    this.#models.delete(index);
    if (!pending) return;
    const retired = pending
      .then(
        async (model) => {
          model.release();
          await model.released;
        },
        () => {}
      )
      .finally(() => this.#retirements.delete(retired));
    this.#retirements.add(retired);
    void retired.catch((error) => {
      this.#retirementErrors.push(error);
    });
  }
  /** Stable source ID -> current InstanceSet handle; IDs survive storage/repack,
   * while runtime handle generations correctly change after cell retirement. */
  placements(key: string): readonly { sourceId: number; source: InstanceSet; id: number }[] {
    const cell = this.#active.get(key);
    if (!cell) return [];
    return cell.ids.flatMap((ids, block) =>
      Array.from(ids, (sourceId, row) => ({
        sourceId,
        source: cell.sets[block]!,
        id: cell.runtimeIds[block]![row]!
      }))
    );
  }
  close(): Promise<void> {
    return (this.#closing ??= this.#close());
  }
  async #close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#abort.abort();
    for (const key of [...this.#active.keys()]) this.deactivateCell(key);
    await Promise.allSettled(this.#loading.values());
    await Promise.allSettled(this.#materialLoads.values());
    await Promise.allSettled(this.#imageLoads.values());
    const models = await Promise.allSettled(this.#models.values());
    for (const model of models) if (model.status === "fulfilled") model.value.release();
    await Promise.all(
      models.flatMap((model) => (model.status === "fulfilled" ? [model.value.released] : []))
    );
    await Promise.allSettled(this.#retirements);
    for (const source of this.#images.values()) source.close();
    this.#images.clear();
    this.#imageLoads.clear();
    this.#imageCharges.clear();
    this.#imageMetadataBytes = 0;
    this.#cellDirectories.clear();
    this.#cellDirectoryBytes = 0;
    this.#startup = undefined;
    this.release.close();
    if (this.#retirementErrors.length)
      throw new AggregateError(this.#retirementErrors, "Asset release Model retirement failed");
  }
  evidence() {
    return {
      cells: this.#active.size,
      loading: this.#loading.size,
      models: this.#models.size,
      geometryMetadataBytes: this.#metadataBytes,
      modelDirectoryBytes: this.#modelDirectoryBytes,
      geometryMetadataLimit: this.geometryMetadataLimit,
      activePlacementCapacity: this.activePlacementCapacity,
      cellDirectoryBytes: this.#cellDirectoryBytes,
      imageMetadataBytes: this.#imageMetadataBytes,
      retiringModels: this.#retirements.size,
      // Device-independent shared worker owner, separate from this release's
      // locator/metadata reader. Includes geometry IO performed in Workers.
      sharedPreparation: cookedAssetPreparation().evidence(),
      instances: [...this.#active.values()].reduce(
        (sum, entry) => sum + entry.sets.reduce((n, set) => n + set.count, 0),
        0
      ),
      ...this.release.evidence()
    };
  }
}

export const loadAssetRelease = (
  url: string,
  signal?: AbortSignal,
  observeAccess?: AssetAccessObserver,
  options?: AssetReleaseSceneOptions
): Promise<AssetReleaseScene> => AssetReleaseScene.open(url, signal, observeAccess, options);

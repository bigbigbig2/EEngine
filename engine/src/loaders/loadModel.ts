import { ModelAsset, type ModelProductTask } from "../assets/ModelAsset.js";
import {
  MemoryWebGeometryPageSpillStoreV1,
  OpfsWebGeometryPageSpillStoreV1,
  type WebGeometryPageSpillStoreV1
} from "../assets/geometry-product/WebGeometryPageSpillStoreV1.js";
import { buildGlbSceneCatalog } from "./gltf/streaming/GlbSceneCatalog.js";
import { openGlbRangeSource } from "./gltf/streaming/GlbRangeSource.js";
import { readGlbModelDefinition } from "./gltf/GlbModelDefinition.js";
import { load_gltf, type LoadGltfOptions } from "./load_gltf.js";

export interface LoadModelOptions {
  readonly scene?: number;
  readonly maxMetadataBytes?: number;
  /** Explicit storage is transferred to this model's content lifetime. */
  readonly store?: WebGeometryPageSpillStoreV1;
  readonly maxStorageBytes?: number;
  readonly createWorker?: () => import("../assets/web-cook/WebCookWorkerTransport.js").WebCookWorkerPort;
  readonly cook?: Omit<LoadGltfOptions, "scene" | "materialOverrides" | "onSceneCatalogReady">;
}

/** @internal U2 CPU/source entry. Root SDK/Renderer publication is completed in U3/U5. */
export async function loadModel(input: string | Blob, options: LoadModelOptions = {}): Promise<ModelAsset> {
  const cook = { ...options.cook },
    scene = options.scene,
    createWorker = options.createWorker;
  const maxMetadataBytes = options.maxMetadataBytes ?? 32 * 1024 * 1024;
  if (!Number.isSafeInteger(maxMetadataBytes) || maxMetadataBytes <= 0)
    throw new RangeError("Model metadata budget must be positive");
  let objectUrl: string | undefined;
  let url = typeof input === "string" ? input : (objectUrl = URL.createObjectURL(input));
  let source: Awaited<ReturnType<typeof openGlbRangeSource>> | undefined;
  let task: ReturnType<typeof load_gltf> | undefined;
  let store = options.store;
  try {
    const sourceOptions = {
      ...cook.source,
      init: cook.source?.init && { ...cook.source.init },
      maxJsonBytes: maxMetadataBytes
    };
    source = await openGlbRangeSource(url, sourceOptions);
    if (
      source.binByteOffset < 0 ||
      (source.json as { asset?: { version?: string } }).asset?.version !== "2.0"
    )
      throw new Error("loadModel currently requires a glTF 2.0 GLB");
    if (typeof input === "string" && source.sourceIdentity.kind === "session") {
      const limit = cook.source?.wholeSourceFallbackBytes ?? 64 * 1024 * 1024;
      if (source.byteLength > limit)
        throw new Error(
          "Unvalidated model URL exceeds the immutable source snapshot budget; supply a strong validator or Blob"
        );
      const bytes = await source.readRange(0, source.byteLength);
      source.release();
      objectUrl = URL.createObjectURL(new Blob([bytes]));
      url = objectUrl;
      source = await openGlbRangeSource(url, sourceOptions);
    }
    const catalog = await buildGlbSceneCatalog(source, { scene, maxMetadataBytes });
    const definition = await readGlbModelDefinition(source, catalog, maxMetadataBytes);
    store ??= await modelStore(options.maxStorageBytes);
    const recipe = cook.recipe && structuredClone(cook.recipe);
    const expectedSourceIdentityHash =
      source.sourceIdentity.kind === "strong-http-validator"
        ? Array.from(source.sourceIdentity.hash)
        : undefined;
    const open = (
      materials?: Parameters<
        NonNullable<import("../assets/ModelAsset.js").ModelContentSource["createVariant"]>
      >[0]
    ) => {
      if (materials && cook.worker && !createWorker)
        throw new Error("Geometry variants require an independent worker factory, not a shared worker port");
      let resolveCatalog!: () => void;
      const catalogReady = new Promise<void>((resolve) => {
        resolveCatalog = resolve;
      });
      const session = load_gltf(url, {
        ...cook,
        source: sourceOptions,
        recipe,
        scene,
        maxMetadataBytes,
        materialOverrides: materials,
        expectedSourceIdentityHash,
        worker: createWorker?.() ?? cook.worker,
        onSceneCatalogReady: () => resolveCatalog()
      });
      let stopped: Promise<void> | undefined;
      const stop = () =>
        (stopped ??=
          session.state === "open"
            ? session.finishCookSession().then(() => {})
            : Promise.resolve().then(() => session.dispose()));
      const productTask: ModelProductTask = { provider: session, finish: stop, release: stop };
      return { session, productTask, catalogReady };
    };
    const first = definition.primitives.length ? open() : undefined;
    task = first?.session;
    const empty: ModelProductTask = {
      provider: { async *revisions() {} },
      finish: async () => {},
      release: () => {}
    };
    const immutableSource = source,
      ownedUrl = objectUrl;
    const asset = ModelAsset.from(definition, {
      store,
      task: first?.productTask ?? empty,
      createVariant: (materials) => open(materials).productTask,
      readImageSource: first ? (index, signal) => first.session.readImageSource(index, signal) : undefined,
      release: () => {
        first?.session.dispose();
        immutableSource.release();
        if (ownedUrl) URL.revokeObjectURL(ownedUrl);
      }
    });
    if (first) {
      const lease = asset.acquireGeometry();
      try {
        await Promise.race([
          first.catalogReady,
          lease.settled.then(() => {
            if (!first.session.catalog) throw new Error("Model cook ended without a catalog");
          })
        ]);
      } catch (error) {
        lease.release();
        asset.release();
        await asset.released;
        throw error;
      } finally {
        lease.release();
      }
    }
    return asset;
  } catch (error) {
    task?.dispose();
    source?.release();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    await store?.dispose();
    throw error;
  }
}

async function modelStore(maxBytes?: number): Promise<WebGeometryPageSpillStoreV1> {
  if (typeof navigator !== "undefined" && navigator.storage?.getDirectory) {
    const directory = await navigator.storage.getDirectory();
    return new OpfsWebGeometryPageSpillStoreV1({
      directory,
      namespace: `model-${crypto.randomUUID()}`,
      maxBytes: maxBytes ?? 2 * 1024 * 1024 * 1024
    });
  }
  return new MemoryWebGeometryPageSpillStoreV1({ maxBytes: maxBytes ?? 32 * 1024 * 1024 });
}

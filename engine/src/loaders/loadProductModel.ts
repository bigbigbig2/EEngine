import { ModelAsset } from "../assets/ModelAsset.js";
import { ModelDefinition } from "../assets/ModelDefinition.js";
import type {
  GeometryProductProviderV1,
  GeometryProductRevisionSourceV1
} from "../assets/geometry-product/GeometryProductV1.js";
import type { VirtualGeometrySceneSourceResultV1 } from "../assets/geometry-product/VirtualGeometrySceneSourceV1.js";
import {
  MemoryWebGeometryPageSpillStoreV1,
  OpfsWebGeometryPageSpillStoreV1,
  type WebGeometryPageSpillStoreV1
} from "../assets/geometry-product/WebGeometryPageSpillStoreV1.js";
import { mat4Identity } from "../core/math/Mat4.js";
import { DrawSide, TransparencyMode } from "../material/enums.js";

export interface LoadProductModelOptions {
  readonly signal?: AbortSignal;
  readonly store?: WebGeometryPageSpillStoreV1;
  readonly maxStorageBytes?: number;
}

/** Prepared/offline content input. Mapping is CPU-only and the complete authored
 * instance/asset dictionary must be present in its first revision. GLB shard
 * streams use loadModel(), whose authored definition precedes cooking. */
export async function loadProductModel(
  provider: GeometryProductProviderV1,
  map: (
    source: GeometryProductRevisionSourceV1
  ) => VirtualGeometrySceneSourceResultV1 | Promise<VirtualGeometrySceneSourceResultV1>,
  options: LoadProductModelOptions = {}
): Promise<ModelAsset> {
  const iterator = provider.revisions(options.signal)[Symbol.asyncIterator]();
  let first: GeometryProductRevisionSourceV1 | undefined;
  let store = options.store;
  try {
    options.signal?.throwIfAborted();
    first = (await iterator.next()).value;
    if (!first) {
      throw new Error("Prepared model provider is empty");
    }
    const initial = await map(first);
    const source = initial.source;
    const definition = new ModelDefinition({
      nodes: [{ id: 0, parentId: null, localMatrix: mat4Identity() }],
      primitives: Array.from({ length: source.count }, (_, i) => ({
        nodeId: 0,
        geometryIndex: source.geometryIndices[i]!,
        materialSlot: source.materialIndices[i]!,
        boundsSphere: Array.from(source.boundsSpheres.subarray(i * 4, i * 4 + 4)) as [
          number,
          number,
          number,
          number
        ],
        flags: ((source.flags?.[i] ?? 6) & 6) | 1,
        localMatrix: source.currentTransforms.subarray(i * 16, i * 16 + 16)
      })),
      materials: initial.materials.map((material, materialIndex) => ({
        materialIndex,
        alphaMode:
          material.transparency_mode === TransparencyMode.AlphaTested
            ? "MASK"
            : material.transparency_mode === TransparencyMode.Transparent
              ? "BLEND"
              : "OPAQUE",
        doubleSided: material.draw_side === DrawSide.Double,
        baseColorFactor: [1, 1, 1, 1],
        metallicFactor: 1,
        roughnessFactor: 1,
        emissiveFactor: [0, 0, 0],
        alphaCutoff: 0.5,
        unlit: material.is_unlit
      }))
    });
    if (!store) {
      store =
        typeof navigator !== "undefined" && navigator.storage?.getDirectory
          ? new OpfsWebGeometryPageSpillStoreV1({
              directory: await navigator.storage.getDirectory(),
              namespace: `product-model-${crypto.randomUUID()}`,
              maxBytes: options.maxStorageBytes ?? 2 * 1024 * 1024 * 1024
            })
          : new MemoryWebGeometryPageSpillStoreV1({ maxBytes: options.maxStorageBytes ?? 32 * 1024 * 1024 });
    }
    const owned = first;
    let closed = false;
    const release = async () => {
      if (closed) {
        return;
      }
      closed = true;
      await iterator.return?.();
    };
    return ModelAsset.from(definition, {
      store,
      task: {
        provider: {
          async *revisions(signal) {
            yield owned;
            for (;;) {
              signal?.throwIfAborted();
              const next = await iterator.next();
              if (next.done) {
                return;
              }
              if (!next.value.descriptor.replaces) {
                next.value.release();
                throw new Error(
                  "Prepared model refinements must replace a complete prior revision; GLB shards require loadModel"
                );
              }
              yield next.value;
            }
          }
        },
        finish: release,
        release
      },
      mapProduct: async (product) => {
        const mapped =
          product.descriptor.productId.every((byte, i) => byte === owned.descriptor.productId[i]) &&
          product.descriptor.revision === owned.descriptor.revision
            ? initial
            : await map(product);
        if (
          mapped.source.count !== source.count ||
          mapped.source.assetCount !== source.assetCount ||
          mapped.materials.length !== initial.materials.length ||
          mapped.source.geometryIndices.some((v, i) => v !== source.geometryIndices[i]) ||
          mapped.source.materialIndices.some((v, i) => v !== source.materialIndices[i]) ||
          mapped.source.currentTransforms.some((v, i) => v !== source.currentTransforms[i]) ||
          mapped.source.currentTransforms.length !== source.currentTransforms.length ||
          source.geometryIndices.some(
            (_, i) => (((mapped.source.flags?.[i] ?? 6) & 6) | 1) !== (((source.flags?.[i] ?? 6) & 6) | 1)
          )
        ) {
          throw new Error("Prepared model refinement changes its immutable authored dictionary");
        }
        return { materials: mapped.materials, profiles: mapped.source.geometryProfiles };
      },
      release() {}
    });
  } catch (error) {
    first?.release();
    await iterator.return?.();
    await store?.dispose();
    throw error;
  }
}

import { loadProductModel } from "../../.test-dist/loaders/loadProductModel.js";
import { buildVirtualGeometrySceneSourceV1 } from "../../.test-dist/assets/geometry-product/VirtualGeometrySceneSourceV1.js";

/** Borrow independent page reads from explicitly caller-owned numeric fixtures.
 * The resulting CPU models use the same source/publication API as applications;
 * this helper owns no Renderer, GPU admission, command or fallback implementation. */
export async function productModelFixture(source, residencies, directory) {
  const instances = [];
  const released = [];
  const dispose = async () => {
    for (const instance of instances) {
      instance.parent?.remove(instance);
      instance.dispose();
    }
    await Promise.all(released);
  };
  try {
    for (const residency of residencies) {
      const slot = residency.productTableSlot;
      const generation = residency.productGeneration;
      const begin = directory?.assetReferenceBegin(slot, generation) ?? 0;
      const count = residency.descriptor.assetRecords.byteLength / 128;
      const placements = [];
      for (let i = 0; i < source.count; i++) {
        if (
          source.productTableSlots &&
          (source.productTableSlots[i] !== slot || source.productGenerations[i] !== generation)
        )
          continue;
        placements.push({
          assetIndex: source.geometryIndices[i] - begin,
          materialIndex: source.materialIndices[i],
          flags: source.flags?.[i] ?? 6,
          transform: source.currentTransforms.slice(i * 16, i * 16 + 16)
        });
      }
      if (!placements.length) continue;
      const borrowed = residency.sourceForStreaming();
      const model = await loadProductModel(
        {
          async *revisions() {
            yield {
              descriptor: borrowed.descriptor,
              readPage: (pageId, signal) => borrowed.readPage(pageId, signal),
              release() {}
            };
          }
        },
        ({ descriptor }) =>
          buildVirtualGeometrySceneSourceV1(
            descriptor,
            source.geometryProfiles.slice(begin, begin + count),
            placements,
            source.materials
          )
      );
      released.push(model.released);
      instances.push(model.instantiate());
      model.release();
    }
    return { instances, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

import type { GpuRenderWorldRuntime } from "../../../engine/src/gpu/GpuRenderWorld.js";
import { imageTarget } from "../../../engine/src/assets/ImageTextureProduct.ts";

/** Published programs/products are immutable. Replacement, append and resync
 * create a new runtime; release drops the cached publication and summary. */
export function createTextureQualityReader() {
  let publication: GpuRenderWorldRuntime | undefined;
  let summary: ReturnType<typeof summarize> | undefined;

  function summarize(runtime: GpuRenderWorldRuntime | undefined) {
    const leaves = new Set(
      runtime?.appearancePrograms.flatMap((program) =>
        program.samples.map((sample) => sample.binding.texture)
      ) ?? []
    );
    const products = new Map(
      [...leaves].map((texture) => [texture.image_source?.identity, texture.image_source?.directory])
    );
    let allLeavesHaveSchema5 = true;
    let allFullMips = true;
    let transferFunctions = true;
    for (const texture of leaves) {
      const metadata = texture.image_source?.directory;
      allLeavesHaveSchema5 &&= metadata?.schemaVersion === 5;
      allFullMips &&=
        !!metadata &&
        metadata.mipCount === Math.floor(Math.log2(Math.max(metadata.width, metadata.height))) + 1;
      transferFunctions &&=
        !!metadata && metadata.planes.every((plane) => plane.target === imageTarget(plane.semantic));
    }
    return Object.freeze({
      productCount: [...products.values()].filter(Boolean).length,
      textureLeafCount: leaves.size,
      allLeavesHaveSchema5,
      allFullMips,
      transferFunctions
    });
  }

  return {
    read(runtime: GpuRenderWorldRuntime | undefined) {
      if (!summary || publication !== runtime) {
        publication = runtime;
        summary = summarize(runtime);
      }
      return summary;
    },
    clear() {
      publication = undefined;
      summary = undefined;
    }
  };
}

import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { createNativeGiBindings } from "../../.test-dist/gpu/NativeGiMaterial.js";
import { planWorldRayMaterials } from "../../.test-dist/render/rayquery/WorldRayMaterial.js";
import { stressWorldRayPacked } from "./reference/world-ray-packed-stress.mjs";

export async function runSurfelGiPackedGpu(device) {
  const graphics = new GraphicsContext(device),
    products = new GeometryProductMultiRuntimeV1(device, {
      slotCapacity: 256,
      metadataCapacities: { asset: 256, root: 256, hierarchy: 256, group: 256, page: 256, vertexFormat: 256 }
    });
  try {
    const builder = new AppearanceGraphBuilder();
    builder.output("baseColor", builder.constant([0.25, 0.5, 0.75]));
    const binding = createNativeGiBindings({
      graph: compileAppearanceGraph(builder.build()),
      bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
      textureRoutingRefs: new Map(),
      textureMipRanges: new Map(),
      texturePublications: new Map(),
      obtainSampler: (d) => graphics.samplers.obtain(d)
    });
    const material = planWorldRayMaterials([
      { materialSlot: 0, binding, constants: Float32Array.from(binding.program.constants) }
    ]);
    return await stressWorldRayPacked({ device, graphics, products, material });
  } finally {
    products.destroy();
    graphics.destroy();
  }
}

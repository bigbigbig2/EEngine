import assert from "node:assert/strict";
import test from "node:test";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { createNativeGiBindings } from "../../.test-dist/gpu/NativeGiMaterial.js";
import { planWorldRayMaterials } from "../../.test-dist/render/rayquery/WorldRayMaterial.js";

globalThis.GPUShaderStage = { COMPUTE: 4, VERTEX: 1, FRAGMENT: 2 };
function material(materialSlot, color, mask = false) {
  const builder = new AppearanceGraphBuilder();
  builder.output("baseColor", builder.constant(color));
  if (mask) builder.output("alpha", builder.constant(0.25));
  const binding = createNativeGiBindings(
    {
      graph: compileAppearanceGraph(builder.build()),
      bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
      textureRoutingRefs: new Map(),
      textureMipRanges: new Map(),
      texturePublications: new Map(),
      obtainSampler() {
        throw new Error("constant projection has no sampler consumer");
      },
    },
    mask,
  );
  return {
    materialSlot,
    binding,
    constants: Float32Array.from(binding.program.constants),
    ...(mask ? { alphaCutoff: 0.5 } : {}),
  };
}

test("current native WorldRay plan owns immutable constant copies and complete sparse slots", () => {
  const sources = [material(3, [1, 2, 3]), material(7, [4, 5, 6])];
  const plan = planWorldRayMaterials(sources);
  const captured = plan.constants.slice();
  sources[0].constants.fill(99);
  assert.deepEqual(plan.constants, captured);
  assert.equal(plan.directory.length, 8 * 4);
  assert.equal(plan.directory[3 * 4 + 3], 1);
  assert.equal(plan.directory[7 * 4 + 3], 1);
  for (const slot of [0, 1, 2, 4, 5, 6]) assert.equal(plan.directory[slot * 4 + 3], 0);
  assert.equal(plan.entries.length, 0, "constant-only projection allocates no resource bindings");
});

test("current WorldRay plan rejects duplicate/out-of-range slots and incomplete or nonfinite constants", () => {
  for (const slot of [3, -1, 0xffffff, Infinity]) {
    assert.throws(
      () => planWorldRayMaterials([material(3, [1, 2, 3]), material(slot, [4, 5, 6])]),
      /unique finite/,
    );
  }
  const source = material(0, [1, 2, 3]);
  assert.throws(
    () => planWorldRayMaterials([{ ...source, constants: new Float32Array(0) }]),
    /complete finite/,
  );
  source.constants[0] = NaN;
  assert.throws(() => planWorldRayMaterials([source]), /complete finite/);
});

test("MASK projection preserves alpha cutoff and separate coverage evaluator", () => {
  const source = material(0, [1, 2, 3], true);
  const plan = planWorldRayMaterials([source]);
  assert.equal(plan.directory[3] & 2, 2);
  assert.equal(new Float32Array(plan.directory.buffer)[2], 0.5);
  assert.match(plan.source, /native_gi_alpha/);
  assert.match(plan.source, /world_ray_material_coverage/);
});

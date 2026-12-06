import "../webgpu-test-globals.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  AppearanceGraphBuilder,
  snapshotAppearanceTexture,
} from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { createNativeMaterialBindings } from "../../.test-dist/gpu/NativeMaterialBindings.js";
import { Texture } from "../../.test-dist/texture/Texture.js";

function material({ offsets = [0, 0, 0], widths = [8192, 8192, 8192], screenPriority = false } = {}) {
  const builder = new AppearanceGraphBuilder(),
    publications = new Map();
  const uv = builder.input("uv0", 2, "surface", undefined, "uv0");
  const table = {};
  for (let index = 0; index < 3; index++) {
    const texture = new Texture();
    const binding = snapshotAppearanceTexture(texture, "linear-rgb");
    const value = builder.texture({ ...binding, offset: [offsets[index], 0] }, uv);
    builder.output(`value${index}`, builder.swizzle(value, [0, 1, 2]));
    const mips = Array.from({ length: Math.log2(widths[index]) + 1 }, (_, level) => ({
      width: Math.max(1, widths[index] >> level),
      height: Math.max(1, widths[index] >> level),
      gridWidth: Math.ceil(Math.max(1, widths[index] >> level) / 128),
      base: index * 8192 + level * 256,
      origin: [0, 0],
    }));
    publications.set(texture, {
      slot: index,
      generation: 1,
      revision: 1,
      virtual: {
        table,
        tableView: {},
        atlas: {},
        atlasView: {},
        mips,
        tailFirst: 7,
        screenPriority,
      },
    });
  }
  const graph = compileAppearanceGraph(builder.build());
  return createNativeMaterialBindings({
    graph,
    program: lowerNativeMaterial(graph),
    bindingSet: { id: 1, generation: 1, textureBanks: [], bankDescriptors: [] },
    textureRoutingRefs: new Map(),
    textureMipRanges: new Map(),
    texturePublications: publications,
    obtainSampler: (descriptor) => ({ descriptor }),
  });
}

test("VT footprint and grid sharing stay data-driven so equal and mismatched instances share one ExecutionBin", () => {
  const original = material(),
    moved = material({ offsets: [0.25, 0.25, 0.25] });
  assert.equal(original.program.key, moved.program.key, "equal groups vary only their instance UV transform");
  assert.notDeepEqual(original.program.constants, moved.program.constants);
  const split = material({ offsets: [0, 0.25, 0] });
  assert.equal(
    original.program.key,
    split.program.key,
    "mismatched UV transforms keep one ExecutionBin and toggle runtime sharing flags",
  );
  assert.notDeepEqual(original.program.constants, split.program.constants);
  const resized = material({ widths: [4096, 4096, 4096] });
  assert.equal(original.program.key, resized.program.key, "equal dimensions remain instance data");
  const mixed = material({ widths: [8192, 4096, 8192] });
  assert.equal(
    original.program.key,
    mixed.program.key,
    "dimension mismatch keeps one ExecutionBin and disables runtime sharing via instance flags",
  );
  assert.notDeepEqual(original.program.constants, mixed.program.constants);
  assert.match(original.program.source, /native_vt_transform_coord\(/);
  assert.match(original.program.source, /native_vt_shared_coord\(/);
  assert.match(original.program.source, /native_vt_lookup_miss\(/);
  const prioritized = material({ screenPriority: true });
  assert.equal(original.program.virtualTextureScreenPriority, false);
  assert.equal(prioritized.program.virtualTextureScreenPriority, true);
  assert.notEqual(
    original.program.key,
    prioritized.program.key,
    "GPU priority specialization cannot share the disabled pipeline",
  );
});

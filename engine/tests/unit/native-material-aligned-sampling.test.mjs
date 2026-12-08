import assert from "node:assert/strict";
import test from "node:test";
import {
  AppearanceGraphBuilder,
  snapshotAppearanceTexture,
} from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { createNativeMaterialBindings } from "../../.test-dist/gpu/NativeMaterialBindings.js";
import { encodeGpuTextureRef } from "../../.test-dist/gpu/GpuTextureRefAbi.js";
import { Texture } from "../../.test-dist/texture/Texture.js";

globalThis.GPUShaderStage = { COMPUTE: 4, FRAGMENT: 2 };

function makeBindings(width, height, alphaMaxLod) {
  const texture = new Texture();
  if (width !== null && height !== null) {
    Object.defineProperty(texture, "image_source", {
      value: {
        identity: `test-${width}x${height}`,
        directory: {
          width,
          height,
          mipCount: 1,
          sourceRevision: "a".repeat(64),
          recipe: "b".repeat(64),
          planes: [
            {
              target: "bc7-rgba",
              semantic: "color-srgb",
              mode: "resident",
              constants: [null, null, null, null],
            },
          ],
        },
      },
      configurable: true,
    });
  }
  const builder = new AppearanceGraphBuilder();
  const uv = builder.input("uv0", 2, "surface", undefined, "uv0");
  const sample = builder.texture(snapshotAppearanceTexture(texture, "linear-rgb"), uv);
  builder.output("baseColor", builder.swizzle(sample, [0, 1, 2]));
  builder.output("alpha", builder.swizzle(sample, [3]));
  const graph = compileAppearanceGraph(builder.build());
  return createNativeMaterialBindings({
    graph,
    program: lowerNativeMaterial(graph),
    bindingSet: {
      id: 0,
      generation: 1,
      textureBanks: [{}],
      bankDescriptors: [{ segment: 1 }],
    },
    textureRoutingRefs: new Map([[texture, encodeGpuTextureRef(0, 1)]]),
    textureMipRanges: new Map([[texture, [0, 10]]]),
    texturePublications: new Map(),
    obtainSampler: (descriptor) => ({ descriptor }),
    ...(alphaMaxLod !== undefined ? { alphaMaxLod } : {}),
  });
}

test("block-aligned BC resident textures emit direct hardware sampling without padded software-aniso loops", () => {
  const aligned = makeBindings(1024, 1024);
  assert.ok(!aligned.program.source.includes("fn image_texture_sample("));
  assert.ok(aligned.program.source.includes("eengine_sample_texture_clamped("));

  const padded = makeBindings(513, 513);
  assert.ok(padded.program.source.includes("fn image_texture_sample("));
  assert.notEqual(aligned.program.key, padded.program.key);
});

test("aligned alpha mip ceiling keeps numeric LOD cap in constants and omits padded capped loops", () => {
  const a = makeBindings(1024, 1024, 6);
  const b = makeBindings(1024, 1024, 8);
  assert.equal(a.program.key, b.program.key);
  assert.notDeepEqual(a.program.constants, b.program.constants);
  assert.ok(a.program.source.includes("eengine_sample_texture_clamped_capped("));
  assert.ok(!a.program.source.includes("fn image_texture_sample_capped("));
});

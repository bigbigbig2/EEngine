import test from "node:test";
import assert from "node:assert/strict";
import { prepareMaterialTextureProducts } from "../../.test-dist/assets/PcMaterialTextures.js";
import { ImageTextureSource } from "../../.test-dist/assets/ImageTextureSource.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { TextureImage } from "../../.test-dist/texture/TextureImage.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import {
  AppearanceGraphBuilder,
  snapshotAppearanceTexture
} from "../../.test-dist/material/AppearanceGraph.js";
import { AppearanceMaterialDefinition } from "../../.test-dist/material/AppearanceMaterialDefinition.js";

function material(texture) {
  const result = new StandardMaterial();
  result.texture_albedo = texture;
  return result;
}
function source() {
  return {
    directory: {
      planes: [
        {
          semantic: "color-rgba",
          addressU: "repeat",
          addressV: "repeat",
          constants: [null, null, null, null]
        }
      ]
    },
    closed: false,
    withAddress() {
      return this;
    },
    close() {
      this.closed = true;
    }
  };
}

test("material preparation shares only within a batch and closes cancelled unpublished sources", async () => {
  const original = ImageTextureSource.importWeb;
  const texture = Texture.from(
    TextureImage.fromArrayBuffer(new Uint8Array([5, 8, 9, 255]), 4, "uint8", 1, 1)
  );
  const imported = [];
  const inputs = [];
  ImageTextureSource.importWeb = async (input) => {
    inputs.push(input);
    const value = source();
    imported.push(value);
    return { source: value, decodeMs: 0 };
  };
  try {
    const first = material(texture),
      second = material(texture);
    await prepareMaterialTextureProducts([first, second]);
    assert.equal(imported.length, 1);
    assert.equal(first.texture_albedo, second.texture_albedo);
    assert.notEqual(first.texture_albedo, texture);
    assert.equal(imported[0].closed, false);
    imported[0].close();
    const fresh = material(texture);
    await prepareMaterialTextureProducts([fresh]);
    assert.equal(imported.length, 2, "a closed prior batch must not poison new material preparation");
    imported[1].close();

    const controller = new AbortController();
    const cancelled = material(texture);
    await assert.rejects(
      prepareMaterialTextureProducts([cancelled], controller.signal, () => controller.abort()),
      /abort/i
    );
    assert.equal(cancelled.texture_albedo, texture, "cancel must not publish partial CPU replacements");
    assert.equal(imported[2].closed, true);
    assert.deepEqual([...new Uint8Array(inputs[0].input)], [5, 8, 9, 255]);
  } finally {
    ImageTextureSource.importWeb = original;
  }
});

test("material raw input rejects capacity before allocating or dispatching an import", async () => {
  const image = TextureImage.fromArrayBuffer(new Uint8Array(4), 4, "uint8", 8192, 8192);
  await assert.rejects(prepareMaterialTextureProducts([material(Texture.from(image))]), /bounded/);
});

test("prepared custom graphs retain identity until an actual texture binding changes", async () => {
  const texture = Texture.fromImageSource(source());
  const graph = new AppearanceGraphBuilder();
  const uv = graph.input("uv0", 2, "surface", undefined, "uv0");
  const sample = graph.texture(snapshotAppearanceTexture(texture, "srgb-rgb"), uv);
  graph.output("baseColor", graph.swizzle(sample, [0, 1, 2]));
  graph.output("alpha", graph.constant(1));
  const material = new StandardMaterial();
  material.is_unlit = true;
  material.appearance_definition = new AppearanceMaterialDefinition(graph.build());
  const definition = material.appearance_definition;
  const revision = material.onStructureChanged.generation;
  await prepareMaterialTextureProducts([material]);
  await prepareMaterialTextureProducts([material]);
  assert.equal(material.appearance_definition, definition);
  assert.equal(material.onStructureChanged.generation, revision);
  texture.wrapS = 0;
  await prepareMaterialTextureProducts([material]);
  assert.notEqual(material.appearance_definition, definition);
  const changed = material.appearance_definition;
  await prepareMaterialTextureProducts([material]);
  assert.equal(material.appearance_definition, changed);
});

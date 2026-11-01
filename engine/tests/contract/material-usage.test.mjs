import assert from "node:assert/strict";
import test from "node:test";
import { compileMaterialUsage } from "../../.test-dist/assets/MaterialUsage.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { TransparencyMode } from "../../.test-dist/material/enums.js";
import {
  AppearanceGraphBuilder,
  snapshotAppearanceTexture
} from "../../.test-dist/material/AppearanceGraph.js";

test("Usage distinguishes live specular A, coverage A and coat normal coordinates", () => {
  const material = new StandardMaterial();
  material.texture_specular = new Texture();
  material.texture_albedo = new Texture();
  material.texture_clearcoat_normal = new Texture();
  material.clearcoat_normal_uv_set = 1;
  material.transparency_mode = TransparencyMode.AlphaTested;
  const ids = new Map(
    [material.texture_specular, material.texture_albedo, material.texture_clearcoat_normal].map(
      (texture, index) => [texture, index]
    )
  );
  const usage = compileMaterialUsage([material], (texture) => ids.get(texture));
  assert.ok(
    usage.textures.some(
      (texture) => texture.texture === 0 && texture.channelMask === 8 && !texture.exactAlphaRequired
    )
  );
  assert.ok(usage.textures.some((texture) => texture.texture === 1 && texture.exactAlphaRequired));
  assert.ok(
    usage.textures.some(
      (texture) => texture.texture === 2 && texture.normalSemantic && texture.coordinateInputs.includes("uv1")
    )
  );
  assert.equal(usage.geometry.attributeMask & 20, 20);
});

test("mutable zero factors remain live and variant requirements form a union", () => {
  const plain = new StandardMaterial();
  // Standard material multiplies the live vertexColor input, even when the
  // source geometry does not author a color stream.
  assert.equal(compileMaterialUsage([plain], () => 0).geometry.attributeMask, 35);
  const normal = new StandardMaterial();
  normal.texture_normal = new Texture();
  normal.normal_scale = 0;
  const usage = compileMaterialUsage([plain, normal], () => 0);
  assert.ok(usage.textures.length > 0);
  assert.equal(usage.geometry.attributeMask & 12, 12);
});

test("custom graph Usage keeps only the consumed channel and coordinates", () => {
  const material = new StandardMaterial();
  material.is_unlit = true;
  material.texture_albedo = new Texture();
  const live = new Texture(),
    dead = new Texture();
  const graph = new AppearanceGraphBuilder();
  const uv1 = graph.input("uv1", 2, "surface", undefined, "uv1");
  const sample = graph.texture(
    snapshotAppearanceTexture(live, "linear-rgb", [0.25, 0.5], [2, 3], 0.125),
    uv1
  );
  const green = graph.swizzle(sample, [1]);
  graph.output("baseColor", graph.combine(green, green, green));
  graph.output("alpha", graph.constant(1));
  const uv0 = graph.input("uv0", 2, "surface", undefined, "uv0");
  graph.texture(snapshotAppearanceTexture(dead, "srgb-rgb"), uv0);
  graph.input("vertexColor", 3, "geometry");
  material.appearance_definition = { graph: graph.build(), products: [] };
  const usage = compileMaterialUsage([material], (texture) => {
    assert.equal(texture, live, "dead custom and unused standard leaves must not request source identities");
    return 7;
  });
  assert.deepEqual(usage.inputs, ["uv1"]);
  assert.equal(usage.geometry.attributeMask, 19, "POSITION + NORMAL + UV1; no UV0, tangent or color");
  assert.equal(usage.textures.length, 1);
  assert.equal(usage.textures[0].channelMask, 2, "only G is read");
  assert.equal(usage.textures[0].texture, 7);
  assert.deepEqual(usage.textures[0].coordinateInputs, ["uv1"]);
  assert.deepEqual(usage.textures[0].offset, [0.25, 0.5]);
  assert.deepEqual(usage.textures[0].scale, [2, 3]);
  assert.equal(usage.textures[0].rotation, 0.125);
  assert.equal(usage.textures[0].normalSemantic, false);
  assert.equal(usage.textures[0].exactAlphaRequired, false);
});

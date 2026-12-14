import assert from "node:assert/strict";
import test from "node:test";
import { parseGltfMaterial } from "../../.test-dist/loaders/gltf/gltfMaterials.js";
import {
  compileCanonicalMaterial,
  MATERIAL_CLOSURE_FAMILY
} from "../../.test-dist/material/CanonicalMaterial.js";
import {
  packGpuClosureMaterial,
  GPU_CLOSURE_MATERIAL_STRIDE
} from "../../.test-dist/gpu/GpuClosureMaterialAbi.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { TextureImage } from "../../.test-dist/texture/TextureImage.js";
import { Sampler2D } from "../../.test-dist/texture/Sampler2D.js";
import { evaluateCompiledAppearance } from "../../.test-dist/material/AppearanceGraphEvaluation.js";
import { fixtureImageSource } from "../oracle/texture-fixture.mjs";
import { materialTextureLeaves } from "../../.test-dist/assets/PcMaterialTextures.js";
import { GPU_MATERIAL_VISIBILITY_INVALID_TEXTURE } from "../../.test-dist/gpu/GpuMaterialVisibilityAbi.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";

function texture() {
  return Texture.from(
    TextureImage.fromSampler2D(new Sampler2D(new Uint8Array([127, 127, 255, 255]), 4, 1, 1))
  );
}

test("canonical reuse observes component, tuple and independently mutated texture dependencies", () => {
  const material = new StandardMaterial();
  const first = compileCanonicalMaterial(material);
  assert.equal(compileCanonicalMaterial(material), first);
  material.diffuse_color.r = 0.125;
  const changedColor = compileCanonicalMaterial(material);
  assert.notEqual(changedColor, first);
  assert.equal(evaluateCompiledAppearance(changedColor.appearance, {
    inputs: { vertexColor: [1, 1, 1], uv0: [0, 0] }, sample: () => [1, 1, 1, 1]
  }).baseColor[0], 0.125);
  material.texture_albedo = texture();
  const withTexture = compileCanonicalMaterial(material);
  material.base_color_uv_offset[0] = 0.375;
  const changedUv = compileCanonicalMaterial(material);
  assert.notEqual(changedUv, withTexture);
  assert.equal(changedUv.samples.find(sample => sample.role === "base").offset[0], 0.375);
  const generation = material.onChanged.generation;
  material.texture_albedo.wrapS = material.texture_albedo.wrapS === 0 ? 1 : 0;
  const changedSampler = compileCanonicalMaterial(material);
  assert.equal(material.onChanged.generation, generation, "texture has an independent owner signal");
  assert.notEqual(changedSampler, changedUv);
  material.texture_albedo.appearance_content_version = "canonical-reuse-fixture-v1";
  const changedContent = compileCanonicalMaterial(material);
  assert.notEqual(changedContent, changedSampler, "initial immutable content version publication remains visible");
  assert.equal(compileCanonicalMaterial(material), changedContent);
});

test("glTF specular, IOR and clearcoat retain factors, channels and independent UVs", () => {
  const textures = Array.from({ length: 5 }, texture);
  const source = {
    name: "coated-glTF",
    pbrMetallicRoughness: { baseColorFactor: [0.3, 0.4, 0.5, 1], metallicFactor: 0.2, roughnessFactor: 0.6 },
    extensions: {
      KHR_materials_ior: { ior: 1.7 },
      KHR_materials_specular: {
        specularFactor: 0.8,
        specularColorFactor: [0.5, 0.6, 0.7],
        specularTexture: { index: 0, texCoord: 1 },
        specularColorTexture: { index: 1, texCoord: 0 }
      },
      KHR_materials_clearcoat: {
        clearcoatFactor: 0.9,
        clearcoatRoughnessFactor: 0.4,
        clearcoatTexture: { index: 2 },
        clearcoatRoughnessTexture: { index: 3, texCoord: 1 },
        clearcoatNormalTexture: { index: 4, texCoord: 2, scale: 0.7 }
      }
    }
  };
  const material = parseGltfMaterial(source, textures);
  const canonical = compileCanonicalMaterial(material);
  assert.equal(canonical.family, MATERIAL_CLOSURE_FAMILY.Coated);
  assert.equal(canonical.ior, 1.7);
  assert.equal(canonical.specularFactor, 0.8);
  assert.deepEqual(canonical.specularColor, [0.5, 0.6, 0.7]);
  assert.equal(canonical.coatFactor, 0.9);
  assert.equal(canonical.coatRoughness, 0.4);
  assert.equal(canonical.coatNormalScale, 0.7);
  assert.equal(canonical.samples.find((sample) => sample.role === "specular").uvSet, 1);
  assert.equal(canonical.samples.find((sample) => sample.role === "coatRoughness").uvSet, 1);
  assert.equal(canonical.samples.find((sample) => sample.role === "coatNormal").uvSet, 2);
  assert.equal(canonical.samples.find((sample) => sample.role === "specularColor").colorDecode, "srgb-rgb");
  assert.equal(canonical.samples.find((sample) => sample.role === "coatNormal").colorDecode, "linear-rgb");

  const refs = new Map(textures.map((value, index) => [value, index + 10]));
  const bytes = packGpuClosureMaterial(material, canonical, refs);
  assert.equal(bytes.byteLength, GPU_CLOSURE_MATERIAL_STRIDE);
  const view = new DataView(bytes.buffer);
  assert.equal(view.getUint32(32, true), 10);
  assert.equal(view.getUint32(32 + 48 * 4, true), 14);
  assert.equal(view.getUint32(32 + 48 * 4 + 4, true), 2);
  assert.ok(Math.abs(view.getFloat32(16 + 12, true) - 0.7) < 1e-6);
});

test("zero coat preserves live texture dependencies and nonzero transmission requires its own provider", () => {
  const material = parseGltfMaterial(
    {
      extensions: {
        KHR_materials_clearcoat: { clearcoatFactor: 0, clearcoatTexture: { index: 0 } }
      }
    },
    [texture()]
  );
  const canonical = compileCanonicalMaterial(material);
  assert.equal(canonical.family, MATERIAL_CLOSURE_FAMILY.Standard);
  assert.ok(canonical.samples.some((sample) => sample.role === "coat"));
  assert.throws(() => packGpuClosureMaterial(material, canonical, new Map()), /coat is not resident/);
  const zeroCoat = packGpuClosureMaterial(material, canonical, new Map([[material.texture_clearcoat, 23]]));
  assert.equal(new DataView(zeroCoat.buffer).getUint32(32 + 48 * 2, true), 23);
  const context = {
    inputs: { vertexColor: [1, 1, 1], uv0: [0, 0] },
    sample: () => [0.5, 0.5, 1, 1]
  };
  assert.equal(evaluateCompiledAppearance(canonical.appearance, context).coatWeight[0], 0);
  material.clearcoat_factor = 0.5;
  const changed = compileCanonicalMaterial(material);
  assert.equal(changed.family, MATERIAL_CLOSURE_FAMILY.Coated);
  assert.equal(evaluateCompiledAppearance(changed.appearance, context).coatWeight[0], 0.25);
  assert.deepEqual(changed.appearance.samples, canonical.appearance.samples);
  material.transmission_factor = 0.5;
  const transmissive = compileCanonicalMaterial(material);
  assert.equal(transmissive.transmission, 0.5);
  assert.equal(transmissive.coverage, "transparent");
  const gltfTrans = parseGltfMaterial(
    {
      extensions: {
        KHR_materials_transmission: { transmissionFactor: 0.5 }
      }
    },
    []
  );
  assert.equal(gltfTrans.transmission_factor, 0.5);
});

test("constant Image5 specular roles publish without residency while native values and edits remain exact", async () => {
  const rgba = new Uint8Array([64, 128, 192, 128]);
  const { source, preparation } = await fixtureImageSource("color-rgba", [{ width: 1, height: 1, rgba }]);
  try {
    const constant = Texture.fromImageSource(source);
    const material = new StandardMaterial();
    material.specular_factor = 0.75;
    material.specular_color_factor.set(0.5, 0.6, 0.7, 1);
    material.texture_specular_color = constant;
    const canonical = compileCanonicalMaterial(material);
    assert.deepEqual(materialTextureLeaves(material), []);
    const bytes = packGpuClosureMaterial(material, canonical, new Map());
    assert.equal(
      new DataView(bytes.buffer).getUint32(32 + 48, true),
      GPU_MATERIAL_VISIBILITY_INVALID_TEXTURE
    );
    const context = {
      inputs: { vertexColor: [1, 1, 1], uv0: [0.2, 0.3] },
      sample: () => assert.fail("Constant role must not sample")
    };
    const value = evaluateCompiledAppearance(canonical.appearance, context).specularColor;
    const linear = (byte) => {
      const x = byte / 255;
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    };
    [0.5, 0.6, 0.7].forEach((factor, index) =>
      assert.ok(Math.abs(value[index] - factor * linear(rgba[index])) < 1e-7)
    );
    material.specular_color_factor.set(0.25, 0.5, 0.75, 1);
    const changed = compileCanonicalMaterial(material);
    packGpuClosureMaterial(material, changed, new Map());
    const edited = evaluateCompiledAppearance(changed.appearance, context).specularColor;
    assert.ok(Math.abs(edited[0] - 0.25 * linear(64)) < 1e-7);
    material.texture_specular_color = texture();
    assert.throws(
      () => packGpuClosureMaterial(material, compileCanonicalMaterial(material), new Map()),
      /specularColor is not resident/
    );
  } finally {
    source.close();
    preparation.dispose();
  }
});

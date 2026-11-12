import { compileMaterialUsage } from "../.test-dist/assets/MaterialUsage.js";
import { parseGltfMaterial } from "../.test-dist/loaders/gltf/gltfMaterials.js";
import { textureFromGltf } from "../.test-dist/loaders/gltf/gltfTextures.js";
import { TextureImage } from "../.test-dist/texture/TextureImage.js";
import { Texture } from "../.test-dist/texture/Texture.js";
import { MATERIAL_TEXTURE_PROPERTIES } from "../.test-dist/assets/PcMaterialTextures.js";
import { validateAlphaHash } from "../.test-dist/material/AlphaHash.js";

export function offlineMaterialInputs(document) {
  const sourceMaterials = [...(document.materials ?? []), {}];
  const images = (document.images ?? []).map(() =>
    TextureImage.fromEncodedImage(new ArrayBuffer(0), "image/png")
  );
  const textures = (document.textures ?? []).map((value) =>
    textureFromGltf(value, images, document.samplers ?? [])
  );
  const materials = sourceMaterials.map((value) => parseGltfMaterial(value, textures));
  for (let index = 0; index < materials.length; index++) {
    const foliage = sourceMaterials[index].extras?.eengineFoliage;
    if (!foliage) continue;
    if (sourceMaterials[index].alphaMode !== "MASK" || foliage.preserveCoverage !== true ||
        !Number.isFinite(foliage.translucencyWeight) || foliage.translucencyWeight < 0 ||
        foliage.translucencyWeight > 1) {
      throw new Error("Explicit foliage source requires MASK, coverage preservation and finite thin transmission");
    }
    materials[index].translucency_weight = foliage.translucencyWeight;
    materials[index].translucency_color.set(1, 1, 1);
    if (foliage.alphaHash) validateAlphaHash(foliage.alphaHash);
  }
  const ids = new Map(textures.map((texture, index) => [texture, index]));
  // A glTF texture/sampler may feed unrelated material roles. Keep authored
  // sampling identity, but give each role its own typed product binding.
  for (const material of materials)
    for (const property of MATERIAL_TEXTURE_PROPERTIES) {
      const original = material[property];
      if (!original) continue;
      const copy = Texture.from(original.image);
      for (const key of [
        "flags",
        "minFilter",
        "magFilter",
        "mipmapFilter",
        "wrapS",
        "wrapT",
        "wrapR",
        "dimensions",
        "mipmapGenerationFilter"
      ])
        copy[key] = original[key];
      ids.set(copy, ids.get(original));
      material[property] = copy;
    }
  const usages = materials.map((material) => compileMaterialUsage([material], (texture) => ids.get(texture)));
  const compatibility = sourceMaterials.map((material, index) => ({
    alphaMode: material.alphaMode ?? "OPAQUE",
    twoSided: material.doubleSided === true,
    normalUvSet: usages[index].geometry.normalUvSet,
    uvWeights: usages[index].geometry.uvWeights,
    attributeMask: usages[index].geometry.attributeMask
    // Sampling scales/normal basis come from the actual graph consumer union,
    // not every authored texture declaration or concrete material/image ID.
  }));
  // Native uses the standard missing-material sentinel; the Scene manifest uses
  // the actual appended default binding. The compatibility itself has no ID.
  usages[0xffffffff] = usages.at(-1);
  compatibility[0xffffffff] = compatibility.at(-1);
  const foliageProfiles = sourceMaterials.map((material) => material.extras?.eengineFoliage?.alphaHash);
  return { sourceMaterials, textures, materials, usages, compatibility, textureIndices: ids, foliageProfiles };
}

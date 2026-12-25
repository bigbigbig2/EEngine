import { compileMaterialUsage } from "../.test-dist/assets/MaterialUsage.js";
import { parseGltfMaterial } from "../.test-dist/loaders/gltf/gltfMaterials.js";
import { textureFromGltf } from "../.test-dist/loaders/gltf/gltfTextures.js";
import { TextureImage } from "../.test-dist/texture/TextureImage.js";
import { MATERIAL_TEXTURE_PROPERTIES, materialTextureSemantic } from "../.test-dist/assets/PcMaterialTextures.js";
import { validateAlphaHash } from "../.test-dist/material/AlphaHash.js";
import { cloneOfflineTexture, hydrateOfflineAppearance } from "./offline-appearance-source.mjs";
import { TransparencyMode } from "../.test-dist/material/enums.js";
import { compileCanonicalMaterial } from "../.test-dist/material/CanonicalMaterial.js";
import { selectAppearanceProductProgram } from "../.test-dist/material/AppearanceGraphCompiler.js";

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
      const copy = cloneOfflineTexture(original);
      ids.set(copy, ids.get(original));
      material[property] = copy;
    }
  const textureBindings = materials.map((material, index) => {
    const custom = hydrateOfflineAppearance(sourceMaterials[index].extras?.eengineAppearance,
      material, textures, ids);
    if (sourceMaterials[index].extras?.eengineAppearance) {
      // Standard alpha inference has no knowledge of explicit graph leaves.
      // Restore the authored source route after graph hydration, before usage.
      material.transparency_mode = sourceMaterials[index].alphaMode === "MASK"
        ? TransparencyMode.AlphaTested : sourceMaterials[index].alphaMode === "BLEND"
          ? TransparencyMode.Transparent : TransparencyMode.Opaque;
    }
    if (custom.length || sourceMaterials[index].extras?.eengineAppearance) return custom;
    return MATERIAL_TEXTURE_PROPERTIES.filter((property) => material[property]).map((property) => ({
      key: property, texture: material[property], textureIndex: ids.get(material[property]),
      semantic: materialTextureSemantic(property),
      decode: ["texture_albedo", "texture_specular_color", "texture_emissive"].includes(property)
        ? "srgb-rgb" : property === "texture_specular" ? "linear-alpha" : "linear-rgb"
    }));
  });
  const usages = materials.map((material) => compileMaterialUsage([material], (texture) => ids.get(texture)));
  // Exact R8 preserves the sampled alpha channel, not RGB used to calculate
  // coverage or its UVs. Those primary samples must remain resident so the
  // visibility/query consumer never depends on a missing virtual page.
  for (let index = 0; index < materials.length; index++) {
    const material = materials[index];
    if (material.transparency_mode !== TransparencyMode.AlphaTested) continue;
    const program = compileCanonicalMaterial(material).appearance;
    const coverage = selectAppearanceProductProgram(program, { alpha: program.outputs.alpha });
    const resident = new Set(coverage.samples.filter(sample => (sample.readMask & 7) !== 0)
      .map(sample => sample.binding.texture));
    for (const binding of textureBindings[index]) binding.residentPrimary = resident.has(binding.texture);
  }
  for (let index = 0; index < sourceMaterials.length; index++) {
    const basis = sourceMaterials[index].extras?.eengineAppearance?.normalUvSet;
    if (basis !== undefined) {
      if (basis !== 0 && basis !== 1) throw new Error("Offline appearance normal basis must name UV0 or UV1");
      // Sampling coordinates and the authored normal basis can differ (e.g.
      // a box-projected texture evaluated by a UV0 tangent Normal Map).
      usages[index] = { ...usages[index], geometry: { ...usages[index].geometry,
        normalUvSet: basis, attributeMask: usages[index].geometry.attributeMask | 4 | (basis === 0 ? 8 : 16) } };
    }
  }
  // Private authenticated authored graph demand, independent of legacy glTF
  // texture slots. A source graph may need UVs even when the approximated
  // Principled route had none; only its qualified domain owns that storage.
  for (let index=0;index<sourceMaterials.length;index++) {
    const extras=sourceMaterials[index].extras,demand=extras?.eengineAuthoredSourceGeometry;
    if(!demand)continue;
    const digest=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
    if(!digest(demand.contractDigest)||demand.contractDigest!==extras.eengineSourceMaterialContract||
       !digest(demand.proofSha256)||!Number.isInteger(demand.attributeMask)||demand.attributeMask===0||
       (demand.attributeMask&~(8|32))!==0||
       ((demand.attributeMask&8)!==0?(!Array.isArray(demand.uv0Weights)||demand.uv0Weights.length!==2||
          !demand.uv0Weights.every(v=>Number.isFinite(v)&&v>0)):demand.uv0Weights!==undefined))
      throw new Error("Invalid authored source geometry demand identity");
    const geometry=usages[index].geometry;
    const uvWeights=[...geometry.uvWeights];
    if(demand.attributeMask&8){uvWeights[0]=Math.max(uvWeights[0],demand.uv0Weights[0]);uvWeights[1]=Math.max(uvWeights[1],demand.uv0Weights[1]);}
    usages[index]={...usages[index],geometry:{...geometry,attributeMask:geometry.attributeMask|demand.attributeMask,uvWeights}};
  }
  // Nanite (SIGGRAPH 2021) implicit tangent space: when a material has UV0/UV1
  // coordinates, derive exact per-triangle tangents analytically in WGSL instead
  // of storing 4 B/vertex explicit tangent + sign streams (~20% geometry savings).
  // Set EENGINE_EXPLICIT_TANGENTS=1 to keep explicit authored tangents.
  if (process.env.EENGINE_EXPLICIT_TANGENTS !== "1") {
    for (let index = 0; index < usages.length; index++) {
      const geom = usages[index].geometry;
      // Runtime implicit tangent shaders select UV0 whenever bit 8 is present and fall back
      // to UV1 only when UV0 is absent. Preserve explicit tangents when normal maps bind UV1
      // on a mesh that also carries UV0 so tangent basis never derives from the wrong UV set.
      const hasUv0 = (geom.attributeMask & 8) !== 0;
      const hasUv1 = (geom.attributeMask & 16) !== 0;
      const canUseImplicit =
        (geom.normalUvSet !== 1 && hasUv0) || (geom.normalUvSet === 1 && !hasUv0 && hasUv1);
      if ((geom.attributeMask & 4) !== 0 && canUseImplicit) {
        usages[index] = {
          ...usages[index],
          geometry: { ...geom, attributeMask: geom.attributeMask & ~4 }
        };
      }
    }
  }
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
  return { sourceMaterials, textures, materials, usages, compatibility, textureIndices: ids, textureBindings, foliageProfiles };
}

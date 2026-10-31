import { geometryAppearanceProfile } from "./GeometryAppearanceProfile.js";
import type { GlbCookMaterialDomain } from "../loaders/gltf/streaming/GlbSceneCatalog.js";

/** Only baked geometry inputs, not numeric shading parameters or placement. */
export function geometryMaterialCompatibility(material: GlbCookMaterialDomain): string {
  if (
    !["OPAQUE", "MASK", "BLEND"].includes(material.alphaMode) ||
    typeof material.doubleSided !== "boolean"
  ) {
    throw new Error("Invalid geometry material classification");
  }
  const slots = [
    material.baseColorTexture,
    material.metallicRoughnessTexture,
    material.normalTexture,
    material.occlusionTexture,
    material.emissiveTexture
  ];
  const appearance = geometryAppearanceProfile(slots, material.normalTexture);
  return JSON.stringify([
    material.alphaMode,
    material.doubleSided,
    appearance.normalUvSet,
    appearance.uvWeights
  ]);
}

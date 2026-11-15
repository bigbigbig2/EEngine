/** Cold source-graph hydration. Runtime keeps the existing Material Product ABI.
 * JSON stores numeric IR and glTF texture ordinals, never GPU resources/code.
 */
import { AppearanceMaterialDefinition } from "../.test-dist/material/AppearanceMaterialDefinition.js";
import { snapshotAppearanceTexture } from "../.test-dist/material/AppearanceGraph.js";
import { Texture } from "../.test-dist/texture/Texture.js";

export function cloneOfflineTexture(original) {
  const texture = Texture.from(original.image);
  for (const name of ["flags", "minFilter", "magFilter", "mipmapFilter", "wrapS", "wrapT", "wrapR", "dimensions", "mipmapGenerationFilter"]) {
    texture[name] = original[name];
  }
  return texture;
}

export function hydrateOfflineAppearance(source, material, textures, ids) {
  if (source === undefined) return [];
  if (source.version !== 1 || !Array.isArray(source.nodes) || source.nodes.length > 8192 || !source.outputs) {
    throw new Error("Invalid offline appearance source version/extent");
  }
  const bindings = [];
  const nodes = source.nodes.map((node, index) => {
    if (node.kind !== "texture") return structuredClone(node);
    const descriptor = node.binding;
    if (!Number.isSafeInteger(descriptor.texture) || !textures[descriptor.texture] ||
        !["color-rgba", "color-rgb", "normal-xy", "data-rgb", "data-rgba"].includes(descriptor.semantic) ||
        !["srgb-rgb", "linear-rgb", "linear-alpha"].includes(descriptor.decode)) {
      throw new Error("Invalid offline appearance texture source");
    }
    if (descriptor.decode === "srgb-rgb" && !descriptor.semantic.startsWith("color-") ||
        descriptor.semantic.startsWith("color-") && descriptor.decode !== "srgb-rgb") {
      throw new Error("Offline appearance texture transfer/semantic mismatch");
    }
    const texture = cloneOfflineTexture(textures[descriptor.texture]);
    ids.set(texture, descriptor.texture);
    bindings.push({ key: `appearance:${index}`, texture, textureIndex: descriptor.texture,
      semantic: descriptor.semantic, decode: descriptor.decode });
    return { kind: "texture", width: node.width, uv: node.uv,
      binding: snapshotAppearanceTexture(texture, descriptor.decode,
        descriptor.offset ?? [0, 0], descriptor.scale ?? [1, 1], descriptor.rotation ?? 0,
        descriptor.range ?? { low: 0, high: 1 }, descriptor.fallback ?? [1, 1, 1, 1]) };
  });
  material.appearance_definition = new AppearanceMaterialDefinition({ nodes, outputs: structuredClone(source.outputs) });
  return bindings;
}

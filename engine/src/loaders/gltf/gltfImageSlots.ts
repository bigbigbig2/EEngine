/**
 * gltfImageSlots：解析 glTF 数据并转换为引擎运行时对象。
 */

import type { GltfDocument, GltfMaterial, GltfTextureDef } from "./GltfLoader.js";
import { gltfTextureSourceIndex } from "./GltfTextureSource.js";

export function collectLoadImageSources(
  materials: GltfMaterial[] | undefined,
  textures: GltfTextureDef[] | undefined,
  loadImageSlots: string[] | undefined,
): Set<number> | null {
  if (!loadImageSlots) return null;
  const a = new Set<number>();
  for (const m of materials!) {
    const pbr = m.pbrMetallicRoughness as Record<string, { index: number } | undefined>;
    const top = m as unknown as Record<string, { index: number } | undefined>;
    for (const g of loadImageSlots) {
      const p = top[g] ?? pbr[g];
      if (p !== undefined) {
        const texture = textures![p.index]!;
        // This stage has no image array yet; the loader validates the final
        // image-domain extent when constructing textures.
        a.add(gltfTextureSourceIndex(texture, Number.MAX_SAFE_INTEGER));
      }
    }
  }
  return a;
}

export function shouldLoadImageSource(allowed: Set<number> | null, sourceIndex: number): boolean {
  if (allowed === null) return true;
  return allowed.has(sourceIndex);
}

export const DEFAULT_GLTF_IMAGE_SLOTS = Object.freeze([
  "baseColorTexture",
  "metallicRoughnessTexture",
  "normalTexture",
  "emissiveTexture",
  "occlusionTexture",
] as const);

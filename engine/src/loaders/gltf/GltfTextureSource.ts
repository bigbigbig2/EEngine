/** Shared source selection for ordinary GLTF, GLB Range and Offline Cook.
 * These producers support Basis/KTX2 and WebP; an invalid preferred source
 * must fail, rather than silently selecting a different authored image. */
export function gltfTextureSourceIndex(
  texture: {
    source?: unknown;
    extensions?: {
      KHR_texture_basisu?: { source?: unknown };
      EXT_texture_webp?: { source?: unknown };
    };
  },
  imageCount: number
): number {
  const extensions = texture.extensions;
  let source = texture.source;
  if (extensions?.KHR_texture_basisu !== undefined) {
    source = extensions.KHR_texture_basisu.source;
  } else if (extensions?.EXT_texture_webp !== undefined) {
    source = extensions.EXT_texture_webp.source;
  }
  if (!Number.isSafeInteger(source) || (source as number) < 0 || (source as number) >= imageCount) {
    throw new Error("glTF texture source is missing or outside the image domain");
  }
  return source as number;
}

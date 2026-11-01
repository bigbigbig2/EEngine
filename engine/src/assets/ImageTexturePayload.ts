import type { ImageTextureDirectory, ImageTextureItem } from "./ImageTextureProduct.js";
import { checkedImageU64 } from "./ImageTextureProduct.js";

/** Transport binding, excluded from the immutable Image Product identity. */
export interface ImagePayloadLocation {
  readonly uri: string;
  readonly offset: string | null;
  readonly objectBytes: string;
}
export type LocatedImageItem = ImageTextureItem & ImagePayloadLocation;
const bindings = new WeakMap<ImageTextureDirectory, ReadonlyMap<string, ImagePayloadLocation>>();

export function bindImagePayloads(
  directory: ImageTextureDirectory,
  locations: ReadonlyMap<string, ImagePayloadLocation>
): void {
  if (bindings.has(directory)) {
    throw new Error("Image transport binding is immutable for its source lifetime");
  }
  const snapshot = new Map<string, ImagePayloadLocation>();
  for (const item of directory.items) {
    const location = locations.get(item.sha256);
    if (
      !location ||
      typeof location.uri !== "string" ||
      !location.uri ||
      location.uri.length > 2048 ||
      /[\u0000-\u001f]/.test(location.uri)
    ) {
      throw new Error("Image payload has no bounded transport locator");
    }
    const end = BigInt(item.bytes) + (location.offset === null ? 0n : checkedImageU64(location.offset));
    const size = checkedImageU64(location.objectBytes);
    if (end > size || (location.offset === null && end !== size)) {
      throw new Error("Image payload locator extent mismatch");
    }
    snapshot.set(
      item.sha256,
      Object.freeze({ uri: location.uri, offset: location.offset, objectBytes: location.objectBytes })
    );
  }
  bindings.set(directory, snapshot);
}

export function locateImageItem(directory: ImageTextureDirectory, item: ImageTextureItem): LocatedImageItem {
  const location = bindings.get(directory)?.get(item.sha256) ?? {
    uri: `${item.sha256}.blob`,
    offset: null,
    objectBytes: String(item.bytes)
  };
  return { ...item, ...location };
}

export function copyImagePayloadBinding(from: ImageTextureDirectory, to: ImageTextureDirectory): void {
  const locations = bindings.get(from);
  if (locations) {
    bindImagePayloads(to, locations);
  }
}

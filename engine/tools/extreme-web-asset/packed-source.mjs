import { ImageTextureSource } from "../../.test-dist/assets/ImageTextureSource.js";
import { imageTextureHash, readImageTextureDirectory } from "../../.test-dist/assets/ImageTextureProduct.js";
import { parseImagePayloadIndex } from "../image-payload-index.mjs";

/** Diagnostic HTTP binding for the same packed compiler product used by the
 * offline publisher. The runtime source/decoder remains the production owner. */
export async function readPackedImage(url, identity, byteLength, signal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error("Packed image directory unavailable");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== byteLength || await imageTextureHash(bytes) !== identity) {
    throw new Error("Packed image directory identity changed");
  }
  const directory = readImageTextureDirectory(bytes);
  const indexResponse = await fetch(new URL("image-payloads.json", url), { signal });
  if (!indexResponse.ok) throw new Error("Packed image index unavailable");
  const metadata = await indexResponse.text();
  if (metadata.length > 16 * 1024 ** 2) throw new Error("Packed image index exceeds capacity");
  const index = parseImagePayloadIndex(JSON.parse(metadata));
  const locations = new Map();
  for (const item of directory.items) {
    const extent = index.items.get(item.sha256);
    if (!extent || extent.bytes !== item.bytes) throw new Error("Packed image item missing");
    locations.set(item.sha256, {
      uri: index.uri,
      offset: String(extent.offset),
      objectBytes: String(index.bytes),
      bytes: item.bytes
    });
  }
  return { directory, locations };
}

export async function openPackedImageSource(url, identity, byteLength, signal, preparation) {
  const { directory, locations } = await readPackedImage(url, identity, byteLength, signal);
  return ImageTextureSource.fromDirectory(identity, url, directory, locations, preparation);
}

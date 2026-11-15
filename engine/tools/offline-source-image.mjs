import { open, stat } from "node:fs/promises";
import { dirname, resolve, isAbsolute } from "node:path";

const MAX_ENCODED_IMAGE_BYTES = 512 * 1024 ** 2;
const SUPPORTED_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/ktx2"]);

/** The source lease authenticates these paths before any worker receives them. */
export function offlineRelativeSourcePath(input, uri) {
  if (typeof uri !== "string" || !uri || uri.includes("?") || uri.includes("#"))
    throw new Error("Offline source URI must be a local relative path");
  const decoded = decodeURIComponent(uri);
  if (decoded.includes(":") || decoded.includes("\0") || isAbsolute(decoded))
    throw new Error("Offline source URI must be a local relative path");
  return resolve(dirname(input), decoded);
}

export async function readOfflineSourceRange(path, offset, length, signal) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) ||
      length < 1 || length > MAX_ENCODED_IMAGE_BYTES)
    throw new RangeError("Encoded image extent exceeds bounded source domain");
  signal?.throwIfAborted();
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (offset > info.size || length > info.size - offset) throw new Error("Encoded image exceeds source file");
    const bytes = Buffer.alloc(length);
    for (let read = 0; read < length;) {
      signal?.throwIfAborted();
      const result = await file.read(bytes, read, length - read, offset + read);
      if (!result.bytesRead) throw new Error("Short encoded image source read");
      read += result.bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

function sniffMime(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (bytes.length >= 12 && bytes.subarray(0, 12).equals(Buffer.from([171, 75, 84, 88, 32, 50, 48, 187, 13, 10, 26, 10]))) return "image/ktx2";
  throw new Error("Unsupported offline image source signature");
}

/** Relative images and any declared bufferView share one bounded range contract.
 * Data URI images are admitted only within the existing bounded JSON metadata.
 */
export async function describeOfflineSourceImages(input, source) {
  const spans = [];
  for (const image of source.document.images ?? []) {
    if ((image.uri === undefined) === (image.bufferView === undefined))
      throw new Error("Image requires exactly one URI or bufferView");
    let descriptor;
    if (image.uri !== undefined) {
      if (image.uri.startsWith("data:")) {
        const match = /^data:(image\/(?:png|jpeg|webp|ktx2));base64,([A-Za-z0-9+/]*={0,2})$/.exec(image.uri);
        if (!match || match[2].length % 4 !== 0) throw new Error("Unsupported image data URI");
        const bytes = Buffer.from(match[2], "base64");
        if (!bytes.length || bytes.length > 64 * 1024 ** 2 || bytes.toString("base64") !== match[2])
          throw new Error("Invalid inline image payload");
        const actual = sniffMime(bytes);
        if (actual !== match[1] || (image.mimeType && image.mimeType !== actual))
          throw new Error("Inline image MIME differs from source signature");
        spans.push({ inlineBase64: match[2], length: bytes.length, mimeType: actual });
        continue;
      }
      const path = offlineRelativeSourcePath(input, image.uri);
      descriptor = { source: path, offset: 0, length: (await stat(path)).size };
    } else {
      const view = source.document.bufferViews?.[image.bufferView];
      if (!Number.isInteger(image.bufferView) || !view || view.extensions?.EXT_meshopt_compression)
        throw new Error("Invalid or compressed image bufferView");
      const buffer = source.document.buffers?.[view.buffer];
      const offset = view.byteOffset ?? 0;
      const length = view.byteLength;
      if (!buffer || !Number.isSafeInteger(buffer.byteLength) || buffer.byteLength < 0 ||
          !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) ||
          length < 1 || offset > buffer.byteLength || length > buffer.byteLength - offset)
        throw new Error("Image bufferView exceeds declared buffer");
      if (buffer.uri?.startsWith("data:")) {
        const match = /^data:(?:application\/octet-stream|application\/gltf-buffer);base64,([A-Za-z0-9+/]*={0,2})$/.exec(buffer.uri);
        if (!match || match[1].length % 4 !== 0) throw new Error("Unsupported inline image buffer");
        const bytes = Buffer.from(match[1], "base64");
        if (bytes.toString("base64") !== match[1] || bytes.length < offset + length)
          throw new Error("Short inline image buffer");
        const slice = bytes.subarray(offset, offset + length), mimeType = sniffMime(slice);
        if (!image.mimeType || image.mimeType !== mimeType) throw new Error("Image bufferView MIME differs from signature");
        spans.push({ inlineBase64: slice.toString("base64"), length, mimeType });
        continue;
      }
      if (buffer.uri) descriptor = { source: offlineRelativeSourcePath(input, buffer.uri), offset, length };
      else {
        if (view.buffer !== 0 || !source.binOffset) throw new Error("Missing embedded image buffer");
        descriptor = { source: input, offset: Number(source.binOffset) + offset, length };
      }
    }
    if (descriptor.length > MAX_ENCODED_IMAGE_BYTES) throw new Error("Encoded image exceeds source capacity");
    // Signature reads are bounded independently of the complete encoded input.
    const prefix = await readOfflineSourceRange(descriptor.source, descriptor.offset,
      Math.min(12, descriptor.length));
    const mimeType = sniffMime(prefix);
    if (image.mimeType && (!SUPPORTED_MIMES.has(image.mimeType) || image.mimeType !== mimeType))
      throw new Error("Image MIME differs from source signature");
    if (image.bufferView !== undefined && !image.mimeType) throw new Error("Image bufferView requires MIME");
    spans.push({ ...descriptor, mimeType });
  }
  return spans;
}

export function offlineImageDependencyPaths(input, document) {
  return (document.images ?? []).filter(image => image.uri && !image.uri.startsWith("data:"))
    .map(image => offlineRelativeSourcePath(input, image.uri));
}

export async function readOfflineSourceImage(descriptor, signal) {
  signal?.throwIfAborted();
  const bytes = descriptor.inlineBase64 !== undefined ? Buffer.from(descriptor.inlineBase64, "base64") :
    await readOfflineSourceRange(descriptor.source, descriptor.offset, descriptor.length, signal);
  if (bytes.length !== descriptor.length || sniffMime(bytes) !== descriptor.mimeType)
    throw new Error("Image source descriptor changed");
  return bytes;
}

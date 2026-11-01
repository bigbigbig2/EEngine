import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function sourcePath(root, uri) {
  if (typeof uri !== "string" || /[?#\\]|^[a-z][a-z0-9+.-]*:/i.test(uri)) {
    throw new Error("Sponza source requires local relative references");
  }
  const path = resolve(root, decodeURIComponent(uri));
  const child = relative(resolve(root), path);
  if (!child || isAbsolute(child) || child === ".." || child.startsWith("..\\") || child.startsWith("../")) {
    throw new Error("Sponza source reference escapes its directory");
  }
  return path;
}

export async function atomicWrite(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  const pending = `${path}.${process.pid}.partial`;
  await writeFile(pending, bytes);
  await rename(pending, path);
}

export async function fetchSourceFile(root, entry, fetcher = fetch) {
  const path = sourcePath(root, entry.path);
  try {
    const bytes = await readFile(path);
    if (bytes.length === entry.bytes && sha256(bytes) === entry.sha256) return bytes;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const response = await fetcher(entry.url, { signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error(`Source ${entry.path}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256) {
    throw new Error(`Source identity mismatch: ${entry.path}`);
  }
  await atomicWrite(path, bytes);
  return bytes;
}

/** Container-only conversion. Original accessors and encoded image bytes stay exact. */
export async function embedGltf(document, read) {
  if (document.asset?.version !== "2.0" || document.buffers?.length !== 1) {
    throw new Error("Expected the pinned single-buffer glTF 2 scene");
  }
  const result = structuredClone(document);
  const geometry = await read(document.buffers[0].uri);
  if (geometry.length !== document.buffers[0].byteLength) throw new Error("Source buffer extent mismatch");
  const chunks = [geometry];
  let size = geometry.length;
  for (const image of result.images ?? []) {
    if (!image.uri || image.bufferView !== undefined) throw new Error("Expected external encoded images");
    const bytes = await read(image.uri);
    const padding = (4 - (size % 4)) % 4;
    chunks.push(Buffer.alloc(padding), bytes);
    size += padding;
    image.bufferView = result.bufferViews.length;
    result.bufferViews.push({ buffer: 0, byteOffset: size, byteLength: bytes.length });
    delete image.uri;
    size += bytes.length;
  }
  result.buffers = [{ byteLength: size }];
  const json = Buffer.from(JSON.stringify(result));
  const jsonChunk = Buffer.alloc((json.length + 3) & ~3, 0x20);
  json.copy(jsonChunk);
  const binary = Buffer.concat([...chunks, Buffer.alloc((4 - (size % 4)) % 4)]);
  const header = Buffer.alloc(20);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + jsonChunk.length + binary.length, 8);
  header.writeUInt32LE(jsonChunk.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binary.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return { bytes: Buffer.concat([header, jsonChunk, binHeader, binary]), document: result };
}

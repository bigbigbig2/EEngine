import { imageTextureHash } from "../ImageTextureProduct.js";

interface Decoder {
  HEAPU8: Uint8Array;
  _malloc(bytes: number): number;
  _free(address: number): void;
  _geometry_zstd_decode(input: number, bytes: number, output: number, decoded: number): number;
  _geometry_mesh_zstd_decode(input: number, bytes: number, output: number, decoded: number): number;
  _geometry_provoking_indices(destination: number, reorder: number, indices: number,
    triangles: number, vertices: number): number;
}
let pending: Promise<Decoder> | undefined;

async function fetchBounded(url: URL, limit: number): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Geometry Zstd dependency unavailable: ${url}`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > limit) {
        throw new RangeError(`Geometry Zstd dependency exceeds ${limit} bytes`);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function decoder(): Promise<Decoder> {
  if (!pending) {
    pending = (async () => {
      const manifest = JSON.parse(
        new TextDecoder().decode(
          await fetchBounded(new URL("./vendor/geometry-zstd/source.json", import.meta.url), 16384)
        )
      );
      const wasm = await fetchBounded(
        new URL("./vendor/geometry-zstd/geometry_zstd.wasm", import.meta.url),
        1024 * 1024
      );
      if (
        (await imageTextureHash(wasm)) !== manifest.hashes["geometry_zstd.wasm"] ||
        manifest.memoryBytes !== 4194304
      ) {
        throw new Error("Geometry Zstd binary identity mismatch");
      }
      const { default: create } = await import("./vendor/geometry-zstd/geometry_zstd.js");
      return create({ wasmBinary: wasm });
    })().catch((error) => {
      pending = undefined;
      throw error;
    });
  }
  return pending;
}

/** Full upstream decompression with a fixed heap and independently validated frame contract. */
export async function decodeGeometryZstd(encoded: Uint8Array, decodedBytes: number): Promise<Uint8Array> {
  return decode(encoded, decodedBytes, false);
}

export async function decodeGeometryMeshZstd(encoded: Uint8Array, decodedBytes: number): Promise<Uint8Array> {
  return decode(encoded, decodedBytes, true);
}

async function decode(encoded: Uint8Array, decodedBytes: number, mesh: boolean): Promise<Uint8Array> {
  if (encoded.length < 1 || encoded.length > 524288 || decodedBytes < 1 || decodedBytes > 524288) {
    throw new RangeError("Geometry Zstd extent exceeds the page contract");
  }
  const module = await decoder();
  const input = module._malloc(encoded.length);
  const output = module._malloc(decodedBytes);
  try {
    if (!input || !output) throw new Error("Geometry Zstd fixed heap exhausted");
    module.HEAPU8.set(encoded, input);
    const result = mesh
      ? module._geometry_mesh_zstd_decode(input, encoded.length, output, decodedBytes)
      : module._geometry_zstd_decode(input, encoded.length, output, decodedBytes);
    if (result !== 0) throw new Error(`Geometry Zstd frame rejected (${result})`);
    return module.HEAPU8.slice(output, output + decodedBytes);
  } finally {
    if (input) module._free(input);
    if (output) module._free(output);
  }
}

export function geometryZstdMemoryBytes(): number {
  return pending ? 4194304 : 0;
}

/** Capability-dependent immutable draw topology, produced by the pinned full
 * donor kernel. All mutable WASM storage is task-local until copied out. */
export async function geometryProvokingTopology(
  triangles: Uint8Array,
  vertexCount: number
): Promise<Readonly<{ indices: Uint32Array; reorder: Uint32Array }>> {
  const triangleCount = triangles.length / 3;
  if (!Number.isInteger(triangleCount) || triangleCount < 1 || triangleCount > 128 ||
      !Number.isInteger(vertexCount) || vertexCount < 1 || vertexCount > 128) {
    throw new RangeError("Provoking topology exceeds the cluster profile");
  }
  const module = await decoder();
  const inputBytes = triangles.length * 4;
  const reorderBytes = (vertexCount + triangleCount) * 4;
  const storage = module._malloc(inputBytes * 2 + reorderBytes);
  if (!storage) {
    throw new Error("Provoking topology fixed heap exhausted");
  }
  try {
    const input = storage;
    const destination = input + inputBytes;
    const reorder = destination + inputBytes;
    const heap = new DataView(module.HEAPU8.buffer);
    for (let i = 0; i < triangles.length; i++) {
      const index = triangles[i]!;
      if (index >= vertexCount) {
        throw new RangeError("Provoking topology references a missing vertex");
      }
      heap.setUint32(input + i * 4, index, true);
    }
    const count = module._geometry_provoking_indices(destination, reorder, input, triangleCount, vertexCount);
    if (count < triangleCount || count > vertexCount + triangleCount) {
      throw new Error("Provoking topology violated the donor count bound");
    }
    return Object.freeze({
      indices: new Uint32Array(module.HEAPU8.slice(destination, destination + inputBytes).buffer),
      reorder: new Uint32Array(module.HEAPU8.slice(reorder, reorder + count * 4).buffer)
    });
  } finally {
    module._free(storage);
  }
}

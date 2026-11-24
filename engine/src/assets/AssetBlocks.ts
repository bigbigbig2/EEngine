import { decodeGeometryZstd, decodeGeometryMeshZstd } from "./codec/GeometryZstd.js";
import { imageTextureHash } from "./ImageTextureProduct.js";

export const ASSET_BLOCK_DIRECTORY_BYTES = 64;
export interface AssetBlock {
  readonly blobId: string;
  readonly offset: bigint;
  readonly encodedBytes: number;
  readonly decodedBytes: number;
  readonly codec: 0 | 1 | 2;
  readonly checksum: number;
  /** 0 geometry page, 1 query page, 2 mesh SDF page (MeshSdfFormatV1.ts). */
  readonly kind: 0 | 1 | 2;
  readonly logicalId: number;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (0xedb88320 & -(value & 1));
  return value >>> 0;
});

export function assetBlockChecksum(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index++) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[index]!) & 255]!;
  }
  return ~crc >>> 0;
}

export function readAssetBlock(view: DataView, at: number): AssetBlock {
  const id = new Uint8Array(view.buffer, view.byteOffset + at, 32);
  const block = {
    blobId: [...id].map((value) => value.toString(16).padStart(2, "0")).join(""),
    offset: view.getBigUint64(at + 32, true),
    encodedBytes: view.getUint32(at + 40, true),
    decodedBytes: view.getUint32(at + 44, true),
    codec: view.getUint32(at + 48, true),
    checksum: view.getUint32(at + 52, true),
    kind: view.getUint32(at + 56, true),
    logicalId: view.getUint32(at + 60, true)
  };
  if (
    block.codec > 2 ||
    block.kind > 2 ||
    block.encodedBytes < 1 ||
    block.encodedBytes > 524288 ||
    block.decodedBytes < 1 ||
    block.decodedBytes > (block.kind === 0 ? 262144 : block.kind === 2 ? 65536 : 524288) ||
    (block.kind === 2 && block.codec > 1) ||
    (block.codec === 0 && block.encodedBytes !== block.decodedBytes)
  )
    throw new Error("Unsupported asset block extent/codec");
  return Object.freeze(block) as AssetBlock;
}

/** Full upstream codec runs once at stream-in. This function owns no cache or
 * GPU state; the preparation task owns the decoded buffer and its byte credit. */
export async function decodeAssetBlock(block: AssetBlock, encoded: Uint8Array): Promise<Uint8Array> {
  if (
    encoded.byteLength !== block.encodedBytes ||
    assetBlockChecksum(encoded) !== block.checksum ||
    (await imageTextureHash(encoded)) !== block.blobId
  )
    throw new Error("Asset block content identity mismatch");
  const decoded =
    block.codec === 0
      ? encoded.slice()
      : block.codec === 2
        ? await decodeGeometryMeshZstd(encoded, block.decodedBytes)
        : await decodeGeometryZstd(encoded, block.decodedBytes);
  if (decoded.length !== block.decodedBytes) throw new Error("Asset block decoded extent mismatch");
  return decoded;
}

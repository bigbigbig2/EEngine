// Geometry ABI V5 / OEGPACK 7 records whose layout differs from V4.
// Contract: docs/design/eengine-vegetation-2026-11.md§3.6.
// C++ mirror: engine/tools/asset-core/include/eengine_asset/{GeometryAbi,OegPackFormat}.h.
// Records with unchanged layout (asset record, hierarchy node, group directory, group
// header, page directory) keep their V4 decoders until M2-1 renames them.
import { GEOMETRY_LAYOUT_V5 as L } from "./GeometryLayoutV5.generated.js";

export const OEGPACK_V7_FORMAT_MAJOR = 7;
export const OEGPACK_V7_FORMAT_MINOR = 0;
export const OEGPACK_V7_HEADER_BYTES = 352;
/** Byte offsets of the fields OEGPACK 7 appends after the 288-byte V4 header. */
export const OEGPACK_V7_HEADER_TAIL = Object.freeze({
  vegetationSectionOffset: 288,
  vegetationSectionBytes: 296,
  atlasBlobOffset: 304,
  atlasBlobBytes: 312,
  groundBlobOffset: 320,
  groundBlobBytes: 328,
  bakeEnvironmentHash128: 336
});

export const GEOMETRY_V5_MESHLET_HEADER_BYTES = L.meshletHeaderBytes;
export const GEOMETRY_V5_MESHLET_LAYOUT = L.meshlet;
export const GEOMETRY_V5_VERTEX_FORMAT_STRIDE = 16;
export const GEOMETRY_V5_ASSET_FLAGS = L.assetFlags;
export const GEOMETRY_V5_ASSET_KNOWN_MASK = 0x17;
export const GEOMETRY_V5_GROUP_FLAGS = L.groupFlags;
/** Bits cook may write in a group directory entry; bit 8 is the runtime EFFECTIVE bit. */
export const GEOMETRY_V5_GROUP_COOK_MASK = 0xbf;
export const GEOMETRY_V5_VOXEL_VERTEX_FORMAT_ID = 0xff;
export const GEOMETRY_V5_MAX_PART_INSTANCES_PER_DOMAIN = 65536;
export const GEOMETRY_V5_MIN_POSITION_STEP_LOG2 = -24;
export const GEOMETRY_V5_MAX_POSITION_STEP_LOG2 = 8;
/** |origin + u| must stay below 2^24 so the integer to float conversion is exact. */
export const GEOMETRY_V5_MAX_QUANTIZED_MAGNITUDE = 1 << 24;
export const VOXEL_CLUSTER_HEADER_V5_BYTES = 32;
export const VOXEL_BRICK_V5_BYTES = 16;
export const VOXEL_ATTRIBUTE_V5_BYTES = 8;
export const VOXEL_MAX_BRICKS_PER_CLUSTER_V5 = 128;

type Vec3 = readonly [number, number, number];
type Vec4 = readonly [number, number, number, number];

function readF32(view: DataView, at: number, count: 3): Vec3;
function readF32(view: DataView, at: number, count: 4): Vec4;
function readF32(view: DataView, at: number, count: number): readonly number[] {
  return Object.freeze(Array.from({ length: count }, (_, i) => view.getFloat32(at + i * 4, true)));
}

function writeF32(view: DataView, at: number, values: readonly number[]): void {
  values.forEach((value, i) => view.setFloat32(at + i * 4, value, true));
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes(hex: string, length: number): Uint8Array {
  if (!/^[0-9a-f]*$/u.test(hex) || hex.length !== length * 2) {
    throw new RangeError(`Expected ${length * 2} lowercase hex digits`);
  }
  return Uint8Array.from({ length }, (_, i) => Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

// --- Header tail -----------------------------------------------------------

export interface OegPackByteRangeV7 {
  readonly offset: bigint;
  readonly bytes: bigint;
}

export interface OegPackHeaderTailV7 {
  readonly vegetationSection: OegPackByteRangeV7;
  readonly atlasBlob: OegPackByteRangeV7;
  readonly groundBlob: OegPackByteRangeV7;
  /** Stage B bake environment; all zero when the pack carries no baked data. */
  readonly bakeEnvironmentHash128: string;
}

/**
 * Decodes and validates the OEGPACK 7 header tail. An empty range must be (0, 0);
 * a present range must start after the header and end inside the file.
 */
export function decodeOegPackHeaderTailV7(view: DataView, fileBytes: bigint): OegPackHeaderTailV7 {
  const T = OEGPACK_V7_HEADER_TAIL;
  const range = (offsetAt: number, bytesAt: number, name: string): OegPackByteRangeV7 => {
    const offset = view.getBigUint64(offsetAt, true);
    const bytes = view.getBigUint64(bytesAt, true);
    if (bytes === 0n ? offset !== 0n : offset < BigInt(OEGPACK_V7_HEADER_BYTES) || offset + bytes > fileBytes) {
      throw new RangeError(`OEGPACK 7 ${name} range is outside the file`);
    }
    return Object.freeze({ offset, bytes });
  };
  return Object.freeze({
    vegetationSection: range(T.vegetationSectionOffset, T.vegetationSectionBytes, "vegetation section"),
    atlasBlob: range(T.atlasBlobOffset, T.atlasBlobBytes, "atlas blob"),
    groundBlob: range(T.groundBlobOffset, T.groundBlobBytes, "ground blob"),
    bakeEnvironmentHash128: bytesToHex(
      new Uint8Array(view.buffer, view.byteOffset + T.bakeEnvironmentHash128, 16)
    )
  });
}

export function encodeOegPackHeaderTailV7(view: DataView, tail: OegPackHeaderTailV7): void {
  const T = OEGPACK_V7_HEADER_TAIL;
  view.setBigUint64(T.vegetationSectionOffset, tail.vegetationSection.offset, true);
  view.setBigUint64(T.vegetationSectionBytes, tail.vegetationSection.bytes, true);
  view.setBigUint64(T.atlasBlobOffset, tail.atlasBlob.offset, true);
  view.setBigUint64(T.atlasBlobBytes, tail.atlasBlob.bytes, true);
  view.setBigUint64(T.groundBlobOffset, tail.groundBlob.offset, true);
  view.setBigUint64(T.groundBlobBytes, tail.groundBlob.bytes, true);
  new Uint8Array(view.buffer, view.byteOffset + T.bakeEnvironmentHash128, 16).set(
    hexToBytes(tail.bakeEnvironmentHash128, 16)
  );
}

// --- Hierarchy PART_REF -----------------------------------------------------

export function packPartRefV5(partInstance: number): number {
  if (!Number.isInteger(partInstance) || partInstance < 0 || partInstance >= GEOMETRY_V5_MAX_PART_INSTANCES_PER_DOMAIN) {
    throw new RangeError("PART_REF part instance is outside the per-domain cook limit");
  }
  return (partInstance << 1) >>> 0;
}

export function hierarchyNodeIsPartRefV5(packed: number): boolean {
  return (packed & 1) === 0 && packed >>> 28 === 0;
}

export function hierarchyNodePartInstanceV5(packed: number): number {
  return (packed >>> 1) & 0x07ffffff;
}

// --- Vertex format ----------------------------------------------------------

export interface VertexFormatRecordV5 {
  readonly streamBytesPerVertex: number;
  readonly attributeMask: number;
  /** xy stream: u16 x | u16 y << 16. */
  readonly positionOffset: number;
  readonly normalOffset: number;
  readonly tangentOffset: number;
  readonly uv0Offset: number;
  readonly uv1Offset: number;
  readonly colorOffset: number;
  /** Derived, not stored: the u16 z stream follows every 4-byte stream. */
  readonly positionZOffset: number;
  readonly positionEncoding: 3;
  readonly tangentSignEncoding: 0 | 1 | 2;
  /** q = 2^positionStepLog2 metres. */
  readonly positionStepLog2: number;
}

export function geometryVertexFormatV5(mask: number, sign: 0 | 1 | 2, positionStepLog2: number): VertexFormatRecordV5 {
  let cursor: number = L.vertex.optionalStreamBegin;
  const take = (active: number): number => {
    if (!(mask & active)) return 255;
    const at = cursor;
    cursor += L.vertex.optionalStreamWidth;
    return at;
  };
  const tangentOffset = take(4),
    uv0Offset = take(8),
    uv1Offset = take(16),
    colorOffset = take(32);
  if (
    (mask & L.vertex.requiredMask) !== L.vertex.requiredMask ||
    (mask & ~L.vertex.knownMask) !== 0 ||
    (mask & 4 ? sign !== 1 && sign !== 2 : sign !== 0) ||
    !Number.isInteger(positionStepLog2) ||
    positionStepLog2 < GEOMETRY_V5_MIN_POSITION_STEP_LOG2 ||
    positionStepLog2 > GEOMETRY_V5_MAX_POSITION_STEP_LOG2
  ) {
    throw new RangeError("Invalid quantized geometry vertex profile");
  }
  return Object.freeze({
    streamBytesPerVertex: cursor + L.vertex.positionZWidth + (sign === 2 ? 2 : 0),
    attributeMask: mask,
    positionOffset: L.vertex.positionXyOffset,
    normalOffset: L.vertex.normalOffset,
    tangentOffset,
    uv0Offset,
    uv1Offset,
    colorOffset,
    positionZOffset: cursor,
    positionEncoding: L.vertex.positionEncoding,
    tangentSignEncoding: sign,
    positionStepLog2
  });
}

export function geometryVertexPayloadBytesV5(count: number, format: VertexFormatRecordV5): number {
  const bytes = count * format.streamBytesPerVertex + (format.tangentSignEncoding === 1 ? Math.ceil(count / 8) : 0);
  return Math.ceil(bytes / 4) * 4;
}

/** Meshlet flags (V4 bits 0–4 unchanged; bit 5 = wide position offsets, M1-5; bit 6 = offline ProvokingMeshlet8Bit). */
export const GEOMETRY_V5_MESHLET_FLAGS = L.meshletFlags;
export const GEOMETRY_V5_MESHLET_KNOWN_FLAGS = 0x7f;

/** Byte offset of the wide high-word stream (u16 hx, hy, hz per vertex) inside a meshlet's vertices. */
export function geometryPositionHighOffsetV5(count: number, format: VertexFormatRecordV5): number {
  return count * format.streamBytesPerVertex + (format.tangentSignEncoding === 1 ? Math.ceil(count / 8) : 0);
}

export function geometryMeshletVertexBytesV5(count: number, format: VertexFormatRecordV5, wide: boolean): number {
  const bytes = geometryPositionHighOffsetV5(count, format) + (wide ? count * L.vertex.positionHighWidth : 0);
  return Math.ceil(bytes / 4) * 4;
}

/**
 * CPU oracle of the WGSL position decode for one meshlet of a V5 group payload:
 * offset = u16 low (xy stream, z stream) | u16 high << 16 when the meshlet is wide;
 * position = f32(origin + offset) × 2^positionStepLog2 (integer add, exact scale).
 */
export function decodeMeshletPositionsV5(group: DataView, meshlet: MeshletHeaderV5, format: VertexFormatRecordV5): Float32Array {
  const count = meshlet.vertexCount;
  const base = meshlet.vertexByteOffset;
  const wide = (meshlet.flags & GEOMETRY_V5_MESHLET_FLAGS.widePosition) !== 0;
  const z = base + format.positionZOffset * count;
  const high = base + geometryPositionHighOffsetV5(count, format);
  const q = 2 ** format.positionStepLog2;
  const out = new Float32Array(count * 3);
  for (let local = 0; local < count; ++local) {
    const xy = base + format.positionOffset * count + local * 4;
    const offsets = [group.getUint16(xy, true), group.getUint16(xy + 2, true), group.getUint16(z + local * 2, true)];
    for (let axis = 0; axis < 3; ++axis) {
      const value = wide ? offsets[axis]! + group.getUint16(high + local * 6 + axis * 2, true) * 65536 : offsets[axis]!;
      out[local * 3 + axis] = (meshlet.positionOrigin[axis]! + value) * q;
    }
  }
  return out;
}

export function encodeVertexFormatV5(view: DataView, at: number, format: VertexFormatRecordV5): void {
  view.setUint16(at, format.streamBytesPerVertex, true);
  view.setUint16(at + 2, format.attributeMask, true);
  [
    format.positionOffset,
    format.normalOffset,
    format.tangentOffset,
    format.uv0Offset,
    format.uv1Offset,
    format.colorOffset,
    format.positionEncoding,
    format.tangentSignEncoding
  ].forEach((value, i) => view.setUint8(at + 4 + i, value));
  view.setInt8(at + L.vertex.positionStepLog2RecordByte, format.positionStepLog2);
  for (let i = 13; i < 16; ++i) view.setUint8(at + i, 0);
}

export function decodeVertexFormatV5(view: DataView, at: number): VertexFormatRecordV5 {
  const sign = view.getUint8(at + 11);
  if (sign > 2 || view.getUint8(at + 10) !== L.vertex.positionEncoding) {
    throw new RangeError("Noncanonical quantized geometry format; recook source");
  }
  const format = geometryVertexFormatV5(
    view.getUint16(at + 2, true),
    sign as 0 | 1 | 2,
    view.getInt8(at + L.vertex.positionStepLog2RecordByte)
  );
  const expected = new DataView(new ArrayBuffer(GEOMETRY_V5_VERTEX_FORMAT_STRIDE));
  encodeVertexFormatV5(expected, 0, format);
  for (let i = 0; i < GEOMETRY_V5_VERTEX_FORMAT_STRIDE; ++i) {
    if (view.getUint8(at + i) !== expected.getUint8(i)) {
      throw new RangeError("Noncanonical quantized geometry format; recook source");
    }
  }
  return format;
}

const decodedVertexFormatCacheV5 = new WeakMap<Uint8Array, Array<VertexFormatRecordV5 | undefined>>();

/** Lazily decodes and caches canonical V5 vertex formats per immutable descriptor format table. */
export function cachedVertexFormatV5(
  vertexFormats: Uint8Array,
  formatId: number
): VertexFormatRecordV5 {
  let cache = decodedVertexFormatCacheV5.get(vertexFormats);
  if (cache === undefined) {
    cache = new Array<VertexFormatRecordV5 | undefined>(vertexFormats.byteLength >>> 4);
    decodedVertexFormatCacheV5.set(vertexFormats, cache);
  }
  let format = cache[formatId];
  if (format === undefined) {
    const formatsView = new DataView(
      vertexFormats.buffer,
      vertexFormats.byteOffset,
      vertexFormats.byteLength
    );
    format = decodeVertexFormatV5(formatsView, formatId * 16);
    cache[formatId] = format;
  }
  return format;
}

/** CPU oracle of the WGSL / C++ decode: integer add, then an exact power-of-two scale. */
export function decodeQuantizedPositionV5(
  origin: Vec3,
  value: Vec3,
  positionStepLog2: number
): Vec3 {
  const q = 2 ** positionStepLog2;
  return Object.freeze(origin.map((o, i) => Math.fround(((o + value[i]!) | 0) * q))) as unknown as Vec3;
}

// --- Meshlet header ---------------------------------------------------------

export interface MeshletHeaderV5 {
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly flags: number;
  readonly vertexByteOffset: number;
  readonly triangleByteOffset: number;
  readonly refineGroupId: number;
  readonly materialId: number;
  readonly bboxMin: Vec3;
  readonly bboxMax: Vec3;
  /** Cluster integer origin in units of q. */
  readonly positionOrigin: Vec3;
}

export function decodeMeshletHeaderV5(view: DataView, at = 0): MeshletHeaderV5 {
  const M = L.meshlet;
  return Object.freeze({
    vertexCount: view.getUint8(at + M.vertexCount),
    triangleCount: view.getUint8(at + M.triangleCount),
    flags: view.getUint16(at + M.flags, true),
    vertexByteOffset: view.getUint32(at + M.vertexByteOffset, true),
    triangleByteOffset: view.getUint32(at + M.triangleByteOffset, true),
    refineGroupId: view.getUint32(at + M.refineGroupId, true),
    materialId: view.getUint32(at + M.materialId, true),
    bboxMin: readF32(view, at + M.bboxMin, 3),
    bboxMax: readF32(view, at + M.bboxMax, 3),
    positionOrigin: Object.freeze([0, 1, 2].map((i) => view.getInt32(at + M.positionOrigin + i * 4, true))) as unknown as Vec3
  });
}

export function encodeMeshletHeaderV5(view: DataView, at: number, header: MeshletHeaderV5): void {
  const M = L.meshlet;
  view.setUint8(at + M.vertexCount, header.vertexCount);
  view.setUint8(at + M.triangleCount, header.triangleCount);
  view.setUint16(at + M.flags, header.flags, true);
  view.setUint32(at + M.vertexByteOffset, header.vertexByteOffset, true);
  view.setUint32(at + M.triangleByteOffset, header.triangleByteOffset, true);
  view.setUint32(at + M.refineGroupId, header.refineGroupId, true);
  view.setUint32(at + M.materialId, header.materialId, true);
  writeF32(view, at + M.bboxMin, header.bboxMin);
  writeF32(view, at + M.bboxMax, header.bboxMax);
  header.positionOrigin.forEach((value, i) => view.setInt32(at + M.positionOrigin + i * 4, value, true));
}

// --- Voxel group payload ----------------------------------------------------

export interface VoxelClusterHeaderV5 {
  readonly origin: Vec3;
  readonly voxelSize: number;
  readonly firstBrick: number;
  readonly brickCount: number;
  readonly flags: number;
  readonly firstAttribute: number;
  readonly refineGroupId: number;
}

export function decodeVoxelClusterHeaderV5(view: DataView, at = 0): VoxelClusterHeaderV5 {
  const brickCount = view.getUint16(at + 20, true);
  if (brickCount < 1 || brickCount > VOXEL_MAX_BRICKS_PER_CLUSTER_V5) {
    throw new RangeError("Voxel cluster brick count must be 1..128");
  }
  return Object.freeze({
    origin: readF32(view, at, 3),
    voxelSize: view.getFloat32(at + 12, true),
    firstBrick: view.getUint32(at + 16, true),
    brickCount,
    flags: view.getUint16(at + 22, true),
    firstAttribute: view.getUint32(at + 24, true),
    refineGroupId: view.getUint32(at + 28, true)
  });
}

export function encodeVoxelClusterHeaderV5(view: DataView, at: number, header: VoxelClusterHeaderV5): void {
  writeF32(view, at, header.origin);
  view.setFloat32(at + 12, header.voxelSize, true);
  view.setUint32(at + 16, header.firstBrick, true);
  view.setUint16(at + 20, header.brickCount, true);
  view.setUint16(at + 22, header.flags, true);
  view.setUint32(at + 24, header.firstAttribute, true);
  view.setUint32(at + 28, header.refineGroupId, true);
}

export interface VoxelBrickV5 {
  /** 64 occupancy bits as [low, high]; bit = x + 4y + 16z. */
  readonly occupancy: readonly [number, number];
  readonly coord: Vec3;
  readonly attributeOffset: number;
}

export function decodeVoxelBrickV5(view: DataView, at = 0): VoxelBrickV5 {
  const packed = view.getUint32(at + 8, true);
  return Object.freeze({
    occupancy: Object.freeze([view.getUint32(at, true), view.getUint32(at + 4, true)]) as readonly [number, number],
    coord: Object.freeze([packed & 0x3ff, (packed >>> 10) & 0x3ff, (packed >>> 20) & 0x3ff]) as unknown as Vec3,
    attributeOffset: view.getUint32(at + 12, true)
  });
}

export function encodeVoxelBrickV5(view: DataView, at: number, brick: VoxelBrickV5): void {
  const [x, y, z] = brick.coord;
  if ([x, y, z].some((c) => !Number.isInteger(c) || c < 0 || c > 0x3ff)) {
    throw new RangeError("Voxel brick coordinate must fit 10 bits per axis");
  }
  view.setUint32(at, brick.occupancy[0], true);
  view.setUint32(at + 4, brick.occupancy[1], true);
  view.setUint32(at + 8, (x | (y << 10) | (z << 20)) >>> 0, true);
  view.setUint32(at + 12, brick.attributeOffset, true);
}

function popcount32(value: number): number {
  let v = value >>> 0;
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** Attribute ordinal of occupied voxel `bit` (§3.6), or -1 when the voxel is empty. */
export function voxelAttributeIndexV5(cluster: VoxelClusterHeaderV5, brick: VoxelBrickV5, bit: number): number {
  const [low, high] = brick.occupancy;
  const word = bit < 32 ? low : high;
  if (((word >>> (bit & 31)) & 1) === 0) return -1;
  const before = bit < 32 ? popcount32(low & ((1 << bit) - 1)) : popcount32(low) + popcount32(high & ((2 ** (bit - 32) - 1) >>> 0));
  return cluster.firstAttribute + brick.attributeOffset + before;
}

export interface VoxelAttributeV5 {
  readonly sqrtAlbedoRgb565: number;
  readonly normalOct: readonly [number, number];
  readonly normalCoherence: number;
  readonly coverage: number;
  readonly transmission: number;
  readonly ao: number;
}

export function decodeVoxelAttributeV5(view: DataView, at = 0): VoxelAttributeV5 {
  return Object.freeze({
    sqrtAlbedoRgb565: view.getUint16(at, true),
    normalOct: Object.freeze([view.getInt8(at + 2), view.getInt8(at + 3)]) as readonly [number, number],
    normalCoherence: view.getUint8(at + 4),
    coverage: view.getUint8(at + 5),
    transmission: view.getUint8(at + 6),
    ao: view.getUint8(at + 7)
  });
}

export function encodeVoxelAttributeV5(view: DataView, at: number, attribute: VoxelAttributeV5): void {
  view.setUint16(at, attribute.sqrtAlbedoRgb565, true);
  view.setInt8(at + 2, attribute.normalOct[0]);
  view.setInt8(at + 3, attribute.normalOct[1]);
  view.setUint8(at + 4, attribute.normalCoherence);
  view.setUint8(at + 5, attribute.coverage);
  view.setUint8(at + 6, attribute.transmission);
  view.setUint8(at + 7, attribute.ao);
}

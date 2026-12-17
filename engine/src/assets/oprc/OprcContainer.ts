/**
 * Binary container framing parser for `OEG10MPK` (`.oprc.pak`) full-scene packages.
 * Zero neural weights; unpacks `TILING47` (`OP2PAK47`), `PROPS98 ` (`OP4K`), and `GEOM551 ` (`OP5PAK01`).
 */

export interface OprcNamedPacket {
  readonly stem: string;
  readonly zstdPayload: Uint8Array;
}

export interface OprcParsedContainer {
  readonly byteLength: number;
  readonly tilingPackets: ReadonlyMap<string, Uint8Array>;
  readonly propPackets: ReadonlyMap<string, Uint8Array>;
  readonly geomChunks: ReadonlyMap<string, Uint8Array>;
}

const textDecoder = new TextDecoder("utf-8", { fatal: true });

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i]!);
  }
  return out;
}

function parseMaterialSection(
  blob: Uint8Array,
  expectedPrefix: string,
  headerBytes: number
): Map<string, Uint8Array> {
  if (blob.byteLength < headerBytes + 4) {
    throw new Error(`OPRC material section truncated (${expectedPrefix})`);
  }
  const magic = readAscii(blob, 0, expectedPrefix.length);
  if (magic !== expectedPrefix) {
    throw new Error(`Expected OPRC material section magic '${expectedPrefix}', got '${magic}'`);
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const count = view.getUint32(headerBytes, true);
  let pos = headerBytes + 4;
  const map = new Map<string, Uint8Array>();
  for (let i = 0; i < count; i++) {
    if (pos + 6 > blob.byteLength) {
      throw new Error("OPRC material packet header truncated");
    }
    const nameLen = view.getUint16(pos, true);
    const payloadLen = view.getUint32(pos + 2, true);
    pos += 6;
    if (pos + nameLen + payloadLen > blob.byteLength) {
      throw new Error("OPRC material packet payload exceeds section bounds");
    }
    const stem = textDecoder.decode(blob.subarray(pos, pos + nameLen)).toLowerCase();
    pos += nameLen;
    map.set(stem, blob.subarray(pos, pos + payloadLen));
    pos += payloadLen;
  }
  return map;
}

export function parseOprcContainer(pakBytes: Uint8Array): OprcParsedContainer {
  if (pakBytes.byteLength < 12 || readAscii(pakBytes, 0, 8) !== "OEG10MPK") {
    throw new Error("Unsupported OPRC container header (expected OEG10MPK)");
  }
  const view = new DataView(pakBytes.buffer, pakBytes.byteOffset, pakBytes.byteLength);
  const sectionCount = view.getUint32(8, true);
  let pos = 12;
  const sections = new Map<string, Uint8Array>();
  for (let i = 0; i < sectionCount; i++) {
    if (pos + 16 > pakBytes.byteLength) {
      throw new Error("OPRC section directory truncated");
    }
    const tag = readAscii(pakBytes, pos, 8);
    const lo = view.getUint32(pos + 8, true);
    const hi = view.getUint32(pos + 12, true);
    const byteLen = hi * 4294967296 + lo;
    pos += 16;
    if (pos + byteLen > pakBytes.byteLength) {
      throw new Error(`OPRC section '${tag}' exceeds file size`);
    }
    sections.set(tag, pakBytes.subarray(pos, pos + byteLen));
    pos += byteLen;
  }

  const tilingSection = sections.get("TILING47");
  const propsSection = sections.get("PROPS98 ");
  const geomSection = sections.get("GEOM551 ");
  if (!geomSection) {
    throw new Error("OPRC container is missing GEOM551 geometry section");
  }

  const tilingPackets = tilingSection
    ? parseMaterialSection(tilingSection, "OP2PAK", 8)
    : new Map<string, Uint8Array>();
  const propPackets = propsSection
    ? parseMaterialSection(propsSection, "OP4K", 4)
    : new Map<string, Uint8Array>();

  if (geomSection.byteLength < 12 || readAscii(geomSection, 0, 8) !== "OP5PAK01") {
    throw new Error("Unsupported GEOM551 header (expected OP5PAK01)");
  }
  const geomView = new DataView(geomSection.buffer, geomSection.byteOffset, geomSection.byteLength);
  const chunkCount = geomView.getUint32(8, true);
  let gPos = 12;
  const geomChunks = new Map<string, Uint8Array>();
  for (let i = 0; i < chunkCount; i++) {
    if (gPos + 8 > geomSection.byteLength) {
      throw new Error("OP5PAK01 chunk header truncated");
    }
    const tag = readAscii(geomSection, gPos, 4);
    const chunkLen = geomView.getUint32(gPos + 4, true);
    gPos += 8;
    if (gPos + chunkLen > geomSection.byteLength) {
      throw new Error(`OP5PAK01 chunk '${tag}' exceeds section bounds`);
    }
    geomChunks.set(tag, geomSection.subarray(gPos, gPos + chunkLen));
    gPos += chunkLen;
  }

  return {
    byteLength: pakBytes.byteLength,
    tilingPackets,
    propPackets,
    geomChunks
  };
}

import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";

// Independent raw container fixture; never used by production or as an adapter.
export function rawOegPackV6Fixture(descriptor, pages) {
  const hash = bytes => createHash("sha256").update(bytes).digest();
  const align = (value, size) => Math.ceil(value / size) * size;
  const table = values => Buffer.from(values.buffer, values.byteOffset, values.byteLength);
  const directory = new DataView(descriptor.groupDirectory.buffer,
    descriptor.groupDirectory.byteOffset, descriptor.groupDirectory.byteLength);
  for (let pageId = 0; pageId < pages.length; pageId++) {
    const groups = [];
    for (let group = 0; group < directory.byteLength / 16; group++) {
      if (directory.getUint32(group * 16, true) === pageId) groups.push(group);
    }
    const identity = createHash("sha256").update("EENGINE-GEOMETRY-PAGE-IDENTITY-V1");
    const count = Buffer.alloc(4); count.writeUInt32LE(groups.length); identity.update(count);
    for (const group of groups) {
      const offset = directory.getUint32(group * 16 + 4, true), length = directory.getUint32(group * 16 + 8, true);
      const record = Buffer.alloc(8); record.writeUInt32LE(group); record.writeUInt32LE(length, 4);
      identity.update(record).update(hash(pages[pageId].subarray(offset, offset + length)));
    }
    descriptor.pageRecords.set(identity.digest().subarray(0, 16), pageId * 32);
  }
  const sections = [table(descriptor.assetRecords), table(descriptor.rootNodeIds),
    table(descriptor.hierarchyNodes), table(descriptor.groupDirectory), table(descriptor.pageRecords),
    table(descriptor.bootstrapPageIds), table(descriptor.vertexFormats), table(descriptor.queryIndex)];
  const offsets = [];
  let end = 256;
  for (const section of sections) { end = align(end, 16); offsets.push(end); end += section.length; }
  const blockOffset = align(end, 16), prefix = align(blockOffset + pages.length * 128, 256);
  const blocks = pages.flatMap((page, id) => [page, descriptor.queryPages[id]]);
  const bytes = Buffer.alloc(prefix + blocks.reduce((sum, block) => sum + block.length, 0));
  bytes.write("OEGPACK\0");
  for (const [at, value] of [[8, 5], [16, 0x01020304], [20, 256], [24, 18], [28, 262144], [36, 1]]) bytes.writeUInt32LE(value, at);
  [sections[0].length / 128, sections[1].length / 4, sections[2].length / 48, sections[3].length / 16,
    pages.length, sections[6].length / 16, sections[5].length / 4].forEach((value, i) => bytes.writeUInt32LE(value, 40 + i * 4));
  [72, 80, 88, 96, 104, 120, 112, 208].forEach((at, i) => bytes.writeBigUInt64LE(BigInt(offsets[i]), at));
  bytes.writeBigUInt64LE(BigInt(prefix), 128); bytes.writeBigUInt64LE(BigInt(bytes.length), 136);
  bytes.writeBigUInt64LE(BigInt(sections[7].length), 216); bytes.set(descriptor.recipeHash, 144);
  const identity = createHash("sha256").update("EENGINE-GEOMETRY-PRODUCT-V5").update(descriptor.recipeHash);
  sections.forEach((section, i) => {
    bytes.set(section, offsets[i]);
    const record = Buffer.alloc(12); record.writeUInt32LE(i); record.writeBigUInt64LE(BigInt(section.length), 4);
    identity.update(record).update(hash(section));
  });
  bytes.set(identity.digest(), 224);
  let cursor = prefix;
  blocks.forEach((block, i) => {
    const at = blockOffset + i * 64;
    bytes.set(hash(block), at); bytes.writeBigUInt64LE(BigInt(cursor), at + 32);
    [block.length, block.length, 0, crc32(block), i % 2, Math.floor(i / 2)]
      .forEach((value, field) => bytes.writeUInt32LE(value, at + 40 + field * 4));
    bytes.set(block, cursor); cursor += block.length;
  });
  bytes.set(hash(bytes.subarray(0, prefix)), 176);
  return new Uint8Array(bytes);
}

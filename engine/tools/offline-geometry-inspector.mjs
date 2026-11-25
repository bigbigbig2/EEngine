import { openOegPackV7 } from "../.test-dist/assets/OegPackV7.js";
import { MemoryRangeReadablePackV6 } from '../.test-dist/assets/OegPackV6.js';
import { inspectGeometryPack } from './asset-size-geometry.mjs';

/** The existing complete accounting inspector, with bounded immutable range reads. */
export async function inspectGeometryProduct(product, read) {
  const metadata = await read(product.metadata, 64 * 1024 ** 2);
  const pack = await openOegPackV7(new MemoryRangeReadablePackV6(metadata));
  const spans = [{ at: 0, bytes: metadata.length, id: product.metadata }], remarks = [];
  for (let page = 0; page < pack.pages.length; page++)for (const kind of ['geometry', 'query']) {
    const block = pack.pages[page][kind];
    spans.push({ at: Number(block.offset), bytes: block.encodedBytes, id: product.pages[page][kind] });
  }
  const sdfPages = pack.meshSdf?.pages ?? [];
  if ((product.meshSdf ?? []).length !== sdfPages.length) throw new Error('Geometry release mesh SDF pages differ from the pack');
  for (let page = 0; page < sdfPages.length; page++)
    spans.push({ at: Number(sdfPages[page].offset), bytes: sdfPages[page].encodedBytes, id: product.meshSdf[page] });
  const detail = await inspectGeometryPack(null, {
    remark: remark => remarks.push(remark), fileBytes: Number(pack.header.fileBytes),
    readRange: async (at, count) => {
      let low = 0, high = spans.length;
      while (low + 1 < high) { const middle = (low + high) >>> 1; if (spans[middle].at <= at) low = middle; else high = middle; }
      const span = spans[low];
      if (!span || at < span.at || at + count > span.at + span.bytes) throw new Error('Accounting virtual geometry range is not declared');
      const bytes = await read(span.id, 64 * 1024 ** 2, at - span.at, count);
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
  });
  return { productId: product.productId, detail, remarks };
}

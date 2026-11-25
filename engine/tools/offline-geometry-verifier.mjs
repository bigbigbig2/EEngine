import { openOegPackV7 } from "../.test-dist/assets/OegPackV7.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MemoryRangeReadablePackV6,
  decodeOegPackPageV5
} from "../.test-dist/assets/OegPackV6.js";
import { descriptorFromOegPack } from "../.test-dist/assets/geometry-product/OegPackProductProvider.js";
import { prepareProductResidentAttributes } from "../.test-dist/assets/geometry-product/GeometryProductResidentAttributes.js";
import {
  geometryQueryIndex,
  verifyGeometryQueryPage,
  decodeGeometryQueryPage,
  geometryQueryClusterGroup,
  geometryQueryPrimitiveIdentity
} from "../.test-dist/assets/geometry-product/GeometryQueryProduct.js";

export function installGeometryVerifierFetch() {
  const original = globalThis.fetch,
    vendor = realpathSync(
      fileURLToPath(new URL("../.test-dist/assets/codec/vendor/geometry-zstd/", import.meta.url))
    );
  globalThis.fetch = async (input, init) => {
    if (input instanceof URL && input.protocol === "file:") {
      const child = relative(vendor, fileURLToPath(input));
      if (!["source.json", "geometry_zstd.wasm"].includes(child))
        throw new Error("Node decoder resource outside pinned vendor");
      return new Response(await readFile(input));
    }
    return original(input, init);
  };
}

/** Same complete production WASM/resident/query/leaf checks, owned by one product. */
export async function verifyGeometryProduct(product, read, onProgress) {
  const counts = {
    geometryProducts: 0,
    pages: 0,
    decodedGeometryBytes: 0,
    decodedQueryBytes: 0,
    leafTriangles: 0
  };
  const pack = await openOegPackV7(new MemoryRangeReadablePackV6(await read(product.metadata)));
  assert.equal(product.productId, pack.header.productId);
  const descriptor = descriptorFromOegPack(pack),
    index = geometryQueryIndex(descriptor);
  const leafCoverage = pack.assets.map((asset) => new Uint8Array(asset.sourceTriangleCount));
  for (let pageId = 0; pageId < pack.pages.length; pageId++) {
    const entry = pack.pages[pageId],
      refs = product.pages[pageId];
    const decoded = await decodeOegPackPageV5(
      pageId,
      await read(refs.geometry, 512 * 1024),
      await read(refs.query, 512 * 1024),
      entry,
      pack.groups,
      pack.vertexFormats,
      true
    );
    await verifyGeometryQueryPage(descriptor, pageId, decoded.queryBytes);
    prepareProductResidentAttributes(descriptor, pageId, decoded.bytes.buffer, decoded.queryBytes);
    const page = decodeGeometryQueryPage(descriptor, pageId, decoded.queryBytes);
    for (let record = 0; record < page.clusterCount; record++) {
      const cluster = page.view.getUint32(64 + record * 20, true);
      if (index.view.getUint32(index.clusters + cluster * 8, true) !== 0xffffffff) continue;
      const group = geometryQueryClusterGroup(index, cluster),
        owner = index.view.getUint32(index.groups + group * 64 + 4, true);
      const triangles = index.view.getUint32(index.clusters + cluster * 8 + 4, true) & 65535;
      for (let triangle = 0; triangle < triangles; triangle++) {
        const source = geometryQueryPrimitiveIdentity(page, cluster, triangle);
        assert.equal(leafCoverage[owner][source], 0, "duplicate source primitive");
        leafCoverage[owner][source] = 1;
        counts.leafTriangles++;
      }
    }
    counts.pages++;
    counts.decodedGeometryBytes += decoded.bytes.length;
    counts.decodedQueryBytes += decoded.queryBytes.byteLength;
    if ((pageId & 63) === 63) onProgress?.({ pages: counts.pages, pagesTotal: pack.pages.length });
  }
  assert.ok(
    leafCoverage.every((values) => values.every((value) => value === 1)),
    "complete source leaf primitive bijection"
  );
  counts.geometryProducts++;
  return {
    ...counts,
    assetBounds: pack.assets.map((asset) => ({ min: asset.boundsMin, max: asset.boundsMax }))
  };
}

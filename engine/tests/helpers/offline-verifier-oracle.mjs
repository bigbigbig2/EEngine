// Serial verification oracle retained for parallel scheduling regression tests only.
import { realpathSync } from "node:fs";
import assert from "node:assert/strict";
import { open, readFile } from "node:fs/promises";
import { resolve, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { verifyAssetRelease } from "../../tools/asset-package-planner.mjs";
import {
  openOegPackV7 as openOegPackV6,
  decodeOegPackV7Page as decodeOegPackPageV5
} from "../../.test-dist/assets/OegPackV7.js";
import { MemoryRangeReadablePackV6 } from "../../.test-dist/assets/OegPackRange.js";
import { descriptorFromOegPack } from "../../.test-dist/assets/geometry-product/OegPackProductProvider.js";
import { prepareProductResidentAttributes } from "../../.test-dist/assets/geometry-product/GeometryProductResidentAttributes.js";
import {
  geometryQueryIndex,
  verifyGeometryQueryPage,
  decodeGeometryQueryPage,
  geometryQueryClusterGroup,
  geometryQueryPrimitiveIdentity
} from "../../.test-dist/assets/geometry-product/GeometryQueryProduct.js";
import { readInstanceProduct } from "../../.test-dist/assets/InstanceProduct.js";
import { readImageTextureDirectory } from "../../.test-dist/assets/ImageTextureProduct.js";
import { unpackMicroNtcTilePayload } from "../../.test-dist/assets/codec/MicroNtcGuidedBc.js";

const directory = resolve(process.argv[2] ?? ".local/validation/asset-release-gpu");
const { root, rows } = await verifyAssetRelease(directory),
  entries = new Map(rows.map((row) => [row.id, row]));
const read = async (id, max = 64 * 1024 ** 2) => {
  const row = entries.get(id);
  if (!row || row.bytes > max) throw new Error("Verification blob capacity/membership failure");
  const file = await open(join(directory, row.uri), "r");
  try {
    const bytes = new Uint8Array(row.bytes);
    let used = 0;
    while (used < bytes.length) {
      const result = await file.read(bytes, used, bytes.length - used, Number(BigInt(row.offset)) + used);
      if (!result.bytesRead) throw new Error("Verification EOF");
      used += result.bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
};
const json = async (id) => JSON.parse(new TextDecoder().decode(await read(id, 8 * 1024 ** 2)));
const originalFetch = globalThis.fetch,
  vendor = fileURLToPath(new URL("../../.test-dist/assets/codec/vendor/geometry-zstd/", import.meta.url));
globalThis.fetch = async (input, init) => {
  if (input instanceof URL && input.protocol === "file:") {
    const child = relative(realpathSync(vendor), realpathSync(fileURLToPath(input)));
    if (!["source.json", "geometry_zstd.wasm"].includes(child))
      throw new Error("Node decoder resource outside pinned vendor");
    return new Response(await readFile(input));
  }
  return originalFetch(input, init);
};
const counts = {
  geometryProducts: 0,
  pages: 0,
  decodedGeometryBytes: 0,
  decodedQueryBytes: 0,
  leafTriangles: 0,
  exactBytes: 0,
  imageItems: 0,
  instances: 0,
  cells: 0
};
try {
  const scene = await json(root.scene),
    stableIds = new Set();
  for (const row of rows.filter((row) => row.kind === "geometry-product")) {
    const product = await json(row.id),
      pack = await openOegPackV6(new MemoryRangeReadablePackV6(await read(product.metadata)));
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
    }
    assert.ok(
      leafCoverage.every((values) => values.every((value) => value === 1)),
      "complete source leaf primitive bijection"
    );
    counts.geometryProducts++;
  }
  for (const row of rows.filter((row) => row.kind === "image-product")) {
    const product = readImageTextureDirectory(await read(row.id, 8 * 1024 ** 2));
    for (const item of product.items) {
      const encoded = await read(item.sha256, 4 * 1024 ** 2);
      if (item.kind === "exact" || item.kind === "bc-page" || item.kind === "ntc-guided-bc") {
        const bytes = item.codec === "zstd" ? zstdDecompressSync(encoded) : encoded;
        assert.equal(bytes.length, item.decodedBytes);
        if (item.kind === "ntc-guided-bc") {
          const decodedNtc = unpackMicroNtcTilePayload(bytes);
          assert.equal(decodedNtc.width, item.width);
          assert.equal(decodedNtc.height, item.height);
          counts.imageItems++;
        } else if (item.kind === "exact") {
          counts.exactBytes += bytes.length;
        } else {
          counts.imageItems++;
        }
      } else counts.imageItems++;
    }
  }
  for (const id of scene.cellPages)
    for (const cell of await json(id)) {
      const product = await json(cell.blob);
      let count = 0;
      for (const block of product.blocks) {
        const input = readInstanceProduct(await read(block.blob, 512 * 1024));
        assert.equal(input.ids.length, block.count);
        for (const id of input.ids) {
          assert.ok(!stableIds.has(id));
          assert.ok(id < scene.placements);
          stableIds.add(id);
        }
        count += input.ids.length;
      }
      assert.equal(count, cell.count);
      counts.instances += count;
      counts.cells++;
    }
  assert.equal(counts.instances, scene.placements);
  assert.equal(counts.cells, scene.cellCount);
  console.log(
    JSON.stringify(
      {
        releaseId: root.releaseId,
        source: scene.source,
        qualityEvaluated: root.qualityEvaluated,
        ...counts,
        contract:
          "All release blobs + all geometry/query pages through pinned WASM and resident validation; complete source leaf and placement coverage"
      },
      null,
      2
    )
  );
} finally {
  globalThis.fetch = originalFetch;
}

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { readBlob } from "../../tools/asset-release-accounting.mjs";
import { verifyAssetRelease } from "../../tools/asset-package-planner.mjs";
import {
  openOegPackV5,
  MemoryRangeReadablePackV5,
  decodeOegPackPageV5
} from "../../.test-dist/assets/OegPackV5.js";
import { descriptorFromOegPack } from "../../.test-dist/assets/geometry-product/OegPackProductProvider.js";
import {
  geometryQueryIndex,
  decodeGeometryQueryPage,
  geometryQueryPrimitiveIdentity
} from "../../.test-dist/assets/geometry-product/GeometryQueryProduct.js";
import {
  decodeGroupHeaderV4,
  decodeMeshletHeaderV4,
  OEGPACK_V4_MESHLET_HEADER_BYTES
} from "../../.test-dist/assets/GeometryAbiV4.js";
import { readInstanceProduct } from "../../.test-dist/assets/InstanceProduct.js";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const originalFetch = globalThis.fetch;
const vendor = fileURLToPath(new URL("../../.test-dist/assets/codec/vendor/geometry-zstd/", import.meta.url));
globalThis.fetch = async (input, init) => {
  if (input instanceof URL && input.protocol === "file:") {
    if (!["source.json", "geometry_zstd.wasm"].includes(relative(vendor, fileURLToPath(input))))
      throw new Error("Decoder resource outside pinned vendor");
    return new Response(await readFile(input));
  }
  return originalFetch(input, init);
};
async function inspect(directory) {
  const verify = directory.endsWith("-before")
    ? (await import("../../../.local/offline-before/engine/tools/asset-package-planner.mjs"))
        .verifyAssetRelease
    : verifyAssetRelease;
  const receipt = await verify(directory);
  const rows = receipt.rows;
  const json = async (id) => JSON.parse(await readBlob(directory, rows, id));
  const scene = await json(receipt.root.scene),
    material = await json(scene.material);
  const geometry = new Map();
  for (const row of rows.filter((row) => row.kind === "geometry-product")) {
    const product = await json(row.id);
    const pack = await openOegPackV5(
      new MemoryRangeReadablePackV5(await readBlob(directory, rows, product.metadata, 64 * 1024 ** 2))
    );
    const descriptor = descriptorFromOegPack(pack),
      query = geometryQueryIndex(descriptor);
    const triangles = pack.assets.map((asset) => new Array(asset.sourceTriangleCount));
    for (const [pageId, page] of pack.pages.entries()) {
      const pair = product.pages[pageId];
      const decoded = await decodeOegPackPageV5(
        pageId,
        await readBlob(directory, rows, pair.geometry),
        await readBlob(directory, rows, pair.query),
        page,
        pack.groups,
        pack.vertexFormats,
        true
      );
      const view = new DataView(decoded.bytes.buffer, decoded.bytes.byteOffset, decoded.bytes.byteLength);
      const mapping = decodeGeometryQueryPage(descriptor, pageId, decoded.queryBytes);
      for (let group = page.firstGroup; group < page.firstGroup + page.groupCount; group++) {
        const entry = pack.groups[group],
          header = decodeGroupHeaderV4(view, entry.offsetInDecodedPage);
        const owner = query.view.getUint32(query.groups + group * 64 + 4, true);
        const firstCluster = query.view.getUint32(query.groups + group * 64 + 8, true);
        for (let cluster = 0; cluster < header.meshletCount; cluster++) {
          const meshlet = decodeMeshletHeaderV4(
            view,
            entry.offsetInDecodedPage + header.meshletHeaderOffset + cluster * OEGPACK_V4_MESHLET_HEADER_BYTES
          );
          if (meshlet.refineGroupId !== 0xffffffff) continue;
          for (let triangle = 0; triangle < meshlet.triangleCount; triangle++) {
            const id = geometryQueryPrimitiveIdentity(mapping, firstCluster + cluster, triangle);
            const bits = Buffer.alloc(36);
            for (let corner = 0; corner < 3; corner++) {
              const local = view.getUint8(
                entry.offsetInDecodedPage + meshlet.triangleByteOffset + triangle * 3 + corner
              );
              for (let axis = 0; axis < 3; axis++)
                bits.writeUInt32LE(
                  view.getUint32(
                    entry.offsetInDecodedPage +
                      meshlet.vertexByteOffset +
                      axis * meshlet.vertexCount * 4 +
                      local * 4,
                    true
                  ),
                  (corner * 3 + axis) * 4
                );
            }
            assert.equal(triangles[owner][id], undefined, "leaf Query source identity must be bijective");
            triangles[owner][id] = bits;
          }
        }
      }
    }
    geometry.set(
      row.id,
      triangles.map((list, asset) => {
        assert.ok(Array.from(list).every(Boolean));
        const min = pack.assets[asset].boundsMin,
          max = pack.assets[asset].boundsMax;
        for (const triangle of list)
          for (let corner = 0; corner < 3; corner++)
            for (let axis = 0; axis < 3; axis++) {
              const position = triangle.readFloatLE((corner * 3 + axis) * 4);
              assert.ok(
                position >= min[axis] && position <= max[axis],
                "domain bounds must enclose all exact leaf vertices"
              );
            }
        return {
          hash: hash(Buffer.concat(list)),
          triangles: list.length,
          bounds: [pack.assets[asset].boundsMin, pack.assets[asset].boundsMax]
        };
      })
    );
  }
  const models = await Promise.all(scene.models.map(json));
  const expanded = [];
  for (const page of scene.cellPages)
    for (const cell of await json(page)) {
      const product = await json(cell.blob);
      for (const block of product.blocks) {
        const instances = readInstanceProduct(await readBlob(directory, rows, block.blob));
        const model = models[block.model];
        // Frozen pre-change representation is an oracle only, never a runtime adapter.
        const domains =
          model.schema === "eengine-model-product-v1"
            ? [{ asset: model.asset, material: model.material }]
            : model.domains.map((domain) => ({
                asset: domain.asset,
                material: model.materials[domain.slot]
              }));
        for (let row = 0; row < instances.ids.length; row++)
          for (const domain of domains) {
            const matrix = Buffer.from(
              instances.matrices.buffer,
              instances.matrices.byteOffset + row * 64,
              64
            );
            expanded.push(
              JSON.stringify({
                geometry: geometry.get(model.geometry)[domain.asset].hash,
                bounds: geometry.get(model.geometry)[domain.asset].bounds,
                matrix: matrix.toString("hex"),
                flags: instances.flags[row],
                material: material.instances[domain.material]
              })
            );
          }
      }
    }
  return { scene, material, expanded: expanded.sort(), geometry, rows, receipt };
}

try {
  const before = await inspect(resolve(process.argv[2])),
    after = await inspect(resolve(process.argv[3]));
  assert.deepEqual(after.material, before.material, "material appearance must be identical");
  assert.deepEqual(
    after.expanded,
    before.expanded,
    "all triangles, materials, flags and placement F32 bits must survive aggregation"
  );
  const result = {
    expandedDomainPlacements: after.expanded.length,
    beforePlacements: before.scene.placements,
    afterPlacements: after.scene.placements,
    beforeModels: before.scene.models.length,
    afterModels: after.scene.models.length,
    exactLeafPlacementMaterialEquivalence: true
  };
  if (process.argv[4]) await writeFile(resolve(process.argv[4]), JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
} finally {
  globalThis.fetch = originalFetch;
}

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { readBlob } from "../../tools/asset-release-accounting.mjs";
import { verifyAssetRelease } from "../../tools/asset-package-planner.mjs";
import {
  openOegPackV7 as openOegPackV6,
  decodeOegPackV7Page as decodeOegPackPageV5
} from "../../.test-dist/assets/OegPackV7.js";
import { MemoryRangeReadablePackV6 } from "../../.test-dist/assets/OegPackRange.js";
import { descriptorFromOegPack } from "../../.test-dist/assets/geometry-product/OegPackProductProvider.js";
import {
  geometryQueryIndex,
  decodeGeometryQueryPage,
  geometryQueryPrimitiveIdentity
} from "../../.test-dist/assets/geometry-product/GeometryQueryProduct.js";
import {
  decodeGroupHeaderV4
} from "../../.test-dist/assets/GeometryAbiV4.js";
import {
  decodeMeshletHeaderV5 as decodeMeshletHeaderV4,
  decodeMeshletPositionsV5,
  GEOMETRY_V5_MESHLET_HEADER_BYTES as OEGPACK_V4_MESHLET_HEADER_BYTES
} from "../../.test-dist/assets/GeometryAbiV5.js";
import { readInstanceProduct } from "../../.test-dist/assets/InstanceProduct.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";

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
  let parentTriangles = 0;
  let liveAttributeUnion = 0;
  for (const row of rows.filter((row) => row.kind === "geometry-product")) {
    const product = await json(row.id);
    const pack = await openOegPackV6(
      new MemoryRangeReadablePackV6(await readBlob(directory, rows, product.metadata, 64 * 1024 ** 2))
    );
    const descriptor = descriptorFromOegPack(pack),
      query = geometryQueryIndex(descriptor);
    const triangles = pack.assets.map((asset) => new Array(asset.sourceTriangleCount));
    const allLods = pack.assets.map(() => new Map());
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
          const leaf = meshlet.refineGroupId === 0xffffffff;
          if (!leaf) parentTriangles += meshlet.triangleCount;
          const format = pack.vertexFormats[header.vertexFormatId];
          liveAttributeUnion |= format.attributeMask;
          assert.ok(
            Number.isFinite(header.parentError) && header.parentError >= 0,
            "finite nonnegative LOD error"
          );
          for (let triangle = 0; triangle < meshlet.triangleCount; triangle++) {
            const id = geometryQueryPrimitiveIdentity(mapping, firstCluster + cluster, triangle);
            const chunks = [];
            for (const field of [format.attributeMask, header.lodLevel, meshlet.flags]) {
              const word = Buffer.alloc(4);
              word.writeUInt32LE(field);
              chunks.push(word);
            }
            const error = Buffer.alloc(4);
            error.writeFloatLE(header.parentError);
            chunks.push(error);
            const positionBits = Buffer.alloc(36);
            for (let corner = 0; corner < 3; corner++) {
              const local = view.getUint8(
                  entry.offsetInDecodedPage + meshlet.triangleByteOffset + triangle * 3 + corner
                ),
                base = entry.offsetInDecodedPage + meshlet.vertexByteOffset,
                count = meshlet.vertexCount;
              // V5: quantized positions; the semantic is the decoded f32 bit pattern.
              const positions = decodeMeshletPositionsV5(
                new DataView(decoded.bytes.buffer, decoded.bytes.byteOffset + entry.offsetInDecodedPage),
                meshlet,
                format
              );
              for (let axis = 0; axis < 3; axis++) {
                const value = positions[local * 3 + axis];
                assert.ok(Number.isFinite(value));
                const word = Buffer.alloc(4);
                word.writeFloatLE(value);
                positionBits.writeUInt32LE(word.readUInt32LE(0), (corner * 3 + axis) * 4);
                chunks.push(word);
              }
              for (const offset of [
                format.normalOffset,
                format.tangentOffset,
                format.uv0Offset,
                format.uv1Offset,
                format.colorOffset
              ]) {
                if (offset === 255) continue;
                const at = base + offset * count + local * 4;
                chunks.push(Buffer.from(decoded.bytes.subarray(at, at + 4)));
                if (offset === format.uv0Offset || offset === format.uv1Offset) {
                  assert.ok(Number.isFinite(decodeFloat16(view.getUint16(at, true))));
                  assert.ok(Number.isFinite(decodeFloat16(view.getUint16(at + 2, true))));
                }
              }
              if (format.tangentSignEncoding) {
                const at =
                  base + count * (format.streamBytesPerVertex - (format.tangentSignEncoding === 2 ? 2 : 0));
                const sign =
                  format.tangentSignEncoding === 1
                    ? (view.getUint8(at + (local >> 3)) >> (local & 7)) & 1
                      ? -32767
                      : 32767
                    : view.getInt16(at + local * 2, true);
                const word = Buffer.alloc(4);
                word.writeInt32LE(sign);
                chunks.push(word);
              }
            }
            const bits = positionBits,
              semantic = hash(Buffer.concat(chunks));
            const key = `${header.lodLevel}/${id}`;
            assert.equal(allLods[owner].has(key), false, "all LOD query triangle identities must be unique");
            allLods[owner].set(key, semantic);
            if (!leaf) continue;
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
          liveAndParentHash: hash(JSON.stringify([...allLods[asset]].sort(([a], [b]) => a.localeCompare(b)))),
          allLodTriangles: allLods[asset].size,
          triangles: list.length,
          bounds: [pack.assets[asset].boundsMin, pack.assets[asset].boundsMax]
        };
      })
    );
  }
  const models = await Promise.all(scene.models.map(json));
  const expanded = [];
  const logical = [];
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
        for (let row = 0; row < instances.ids.length; row++) {
          logical.push(
            JSON.stringify({
              id: instances.ids[row],
              domains: model.domains?.map((domain) => ({ source: domain.source, slot: domain.slot })),
              matrix: Buffer.from(
                instances.matrices.buffer,
                instances.matrices.byteOffset + row * 64,
                64
              ).toString("hex"),
              flags: instances.flags[row]
            })
          );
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
                liveAndParentHash: geometry.get(model.geometry)[domain.asset].liveAndParentHash,
                matrix: matrix.toString("hex"),
                flags: instances.flags[row],
                material: material.instances[domain.material]
              })
            );
          }
        }
      }
    }
  return {
    parentTriangles,
    liveAttributeUnion,
    logical: logical.sort(),
    scene,
    material,
    expanded: expanded.sort(),
    geometry,
    rows,
    receipt
  };
}

try {
  const before = await inspect(resolve(process.argv[2])),
    after = await inspect(resolve(process.argv[3]));
  assert.deepEqual(after.material, before.material, "material appearance must be identical");
  if (!process.argv[2].endsWith("-before"))
    assert.deepEqual(
      after.logical,
      before.logical,
      "stable placement IDs, source primitive slots, flags and F32 transforms remain exact"
    );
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
    exactLeafPlacementMaterialEquivalence: true,
    allLiveEncodedAttributesBitExact: true,
    parentTriangles: after.parentTriangles,
    liveAttributeUnion: after.liveAttributeUnion,
    parentLodErrorAndSemanticEquivalence: true,
    tolerance:
      "Encoded live runtime streams and LOD error F32 bits compare exactly (0 additional tolerance); no quantization changes. Authored->existing half/octahedral encodings retain their existing precision."
  };
  if (process.argv[4]) await writeFile(resolve(process.argv[4]), JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
} finally {
  globalThis.fetch = originalFetch;
}

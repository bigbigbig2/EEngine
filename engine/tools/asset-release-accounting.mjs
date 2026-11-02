import { readFile, open } from "node:fs/promises";
import { join } from "node:path";
import { verifyAssetRelease } from "./asset-package-planner.mjs";
import { inspectGeometryPack, geometryCounts, addCounts } from "./asset-size-geometry.mjs";
import { openOegPackV5, MemoryRangeReadablePackV5 } from "../.test-dist/assets/OegPackV5.js";
import { imagePlaneConstant } from "../.test-dist/assets/ImageTextureProduct.js";

/** Mutually exclusive physical accounting of the release, never compiler scratch. */
export async function accountAssetRelease(directory, { signal, producerEvidence } = {}) {
  const { root, rows, files } = await verifyAssetRelease(directory, null, signal);
  const rootBytes = (await readFile(join(directory, "release.json"))).length;
  const total = {
    geometry: 0,
    query: 0,
    image: 0,
    material: 0,
    instance: 0,
    metadata: rootBytes,
    packaging: 0
  };
  const category = (kind) =>
    ["geometry", "geometry-metadata"].includes(kind)
      ? "geometry"
      : kind === "query"
        ? "query"
        : ["image", "image-product", "exact-alpha"].includes(kind)
          ? "image"
          : kind === "material"
            ? "material"
            : kind === "instance"
              ? "instance"
              : "metadata";
  const kinds = {};
  for (const row of rows) {
    total[category(row.kind)] += row.bytes;
    const kind = (kinds[row.kind] ??= { bytes: 0, decodedBytes: 0, blobs: 0 });
    kind.bytes += row.bytes;
    kind.decodedBytes += row.decodedBytes;
    kind.blobs++;
  }
  for (const record of files.values()) if (record.kind === "metadata") total.metadata += record.bytes;
  // Native prefix contains graph Query index; reclassify its exact physical slice.
  for (const row of rows.filter((row) => row.kind === "geometry-metadata")) {
    const file = await open(join(directory, row.uri), "r");
    try {
      const bytes = Buffer.alloc(256);
      if ((await file.read(bytes, 0, 256, Number(BigInt(row.offset)))).bytesRead !== 256)
        throw new Error("Short geometry header in release");
      const query = Number(bytes.readBigUInt64LE(216));
      total.geometry -= query;
      total.query += query;
    } finally {
      await file.close();
    }
  }
  const physicalBytes = rootBytes + [...files.values()].reduce((sum, file) => sum + file.bytes, 0);
  if (Object.values(total).reduce((sum, n) => sum + n, 0) !== physicalBytes)
    throw new Error("Release physical size does not reconcile");
  const manifest = await readBlob(directory, rows, root.scene);
  const scene = JSON.parse(manifest),
    material = JSON.parse(await readBlob(directory, rows, scene.material));
  const remarks = [],
    geometry = {
      sourceTriangles: 0,
      leaf: geometryCounts(),
      parent: geometryCounts(),
      byLod: {},
      packs: [],
      encodedBytes: kinds.geometry?.bytes ?? 0,
      decodedBytes: kinds.geometry?.decodedBytes ?? 0
    },
    query = {};
  const entries = new Map(rows.map((row) => [row.id, row]));
  for (const row of rows.filter((row) => row.kind === "geometry-product")) {
    const product = JSON.parse(await readBlob(directory, rows, row.id));
    const metadata = await readBlob(directory, rows, product.metadata, 64 * 1024 ** 2);
    const pack = await openOegPackV5(new MemoryRangeReadablePackV5(metadata));
    const spans = [{ at: 0, bytes: metadata.length, id: product.metadata }];
    for (let page = 0; page < pack.pages.length; page++)
      for (const kind of ["geometry", "query"]) {
        const block = pack.pages[page][kind];
        spans.push({ at: Number(block.offset), bytes: block.encodedBytes, id: product.pages[page][kind] });
      }
    const detail = await inspectGeometryPack(null, {
      signal,
      remark: (remark) => remarks.push(remark),
      fileBytes: Number(pack.header.fileBytes),
      readRange: async (at, count) => {
        let low = 0,
          high = spans.length;
        while (low + 1 < high) {
          const middle = (low + high) >>> 1;
          if (spans[middle].at <= at) low = middle;
          else high = middle;
        }
        const span = spans[low];
        if (!span || at < span.at || at + count > span.at + span.bytes)
          throw new Error("Accounting virtual geometry range is not declared");
        const location = entries.get(span.id),
          file = await open(join(directory, location.uri), "r");
        try {
          const bytes = Buffer.alloc(count);
          if (
            (await file.read(bytes, 0, count, Number(BigInt(location.offset)) + at - span.at)).bytesRead !==
            count
          )
            throw new Error("Short accounting Range");
          return bytes;
        } finally {
          await file.close();
        }
      }
    });
    geometry.packs.push({ productId: product.productId, ...detail });
    geometry.sourceTriangles += detail.sourceTriangles;
    total.geometry -= detail.directoryBytes + detail.packagingBytes;
    total.metadata += detail.directoryBytes;
    total.packaging += detail.packagingBytes;
    addCounts(geometry.leaf, detail.leaf);
    addCounts(geometry.parent, detail.parent);
    addCounts(query, detail.query);
    for (const [lod, counts] of Object.entries(detail.byLod)) addCounts((geometry.byLod[lod] ??= {}), counts);
  }
  const image = {
    encodedBytes: (kinds.image?.bytes ?? 0) + (kinds["exact-alpha"]?.bytes ?? 0),
    exactAlpha: kinds["exact-alpha"] ?? null,
    directory: kinds["image-product"] ?? null,
    bySemantic: {},
    byMip: {},
    byMode: {},
    constants: 0,
    logicalPayloadBytes: 0
  };
  for (const row of rows.filter((row) => row.kind === "image-product")) {
    const directoryProduct = JSON.parse(await readBlob(directory, rows, row.id));
    for (const plane of directoryProduct.planes)
      if (imagePlaneConstant(plane)) {
        image.constants++;
        remarks.push({
          object: row.id,
          action: "constant-fold",
          decision: "eliminated",
          evidence: "measured",
          reason:
            "Every consumed canonical mip has the same UNORM8 constant; no payload, GPU texture or stable-frame sample is required"
        });
      }
    for (const item of directoryProduct.items) {
      const plane = directoryProduct.planes[item.plane];
      if (item.kind === "exact")
        remarks.push({
          object: `${row.id}/${item.id}`,
          action: "exact-mask-transport",
          decision: item.codec === "raw" ? "retained" : "encoded",
          evidence: "measured",
          reason:
            item.codec === "raw"
              ? "Exact R8 owner retained raw; an independent compressed frame must be strictly smaller including its header"
              : "Independent checksummed Zstd frame restores the identical R8 owner; exact does not require raw storage",
          before: { logicalBytes: item.decodedBytes },
          after: { physicalBytes: item.bytes }
        });
      for (const [table, key] of [
        [image.bySemantic, plane.semantic],
        [image.byMip, item.mip],
        [image.byMode, plane.mode]
      ]) {
        const counts = (table[key] ??= { items: 0, encodedBytes: 0, decodedBytes: 0 });
        counts.items++;
        counts.encodedBytes += item.bytes;
        counts.decodedBytes += item.decodedBytes;
      }
      image.logicalPayloadBytes += item.bytes;
    }
    remarks.push({
      object: row.id,
      action: "channel-liveness",
      decision: "measured",
      evidence: "measured",
      reason: `Logical ${directoryProduct.logicalSemantic}; live channel mask ${directoryProduct.channelMask}; physical targets ${directoryProduct.planes.map((plane) => plane.target).join(",")}; sampler/address lives in Material binding`
    });
  }
  for (const job of producerEvidence?.jobs ?? [])
    for (const [bit, name] of [
      [4, "TANGENT"],
      [8, "UV0"],
      [16, "UV1"],
      [32, "COLOR"]
    ]) {
      if (!(job.attributeMask & bit)) continue;
      const retained = !!(job.emittedAttributeMask & bit);
      remarks.push({
        object: `mesh:${job.mesh}/primitive:${job.primitive}`,
        action: retained ? "retain-attribute" : "eliminate-attribute",
        decision: retained ? "retained" : "eliminated",
        evidence: "measured",
        reason: `${name} ${retained ? "has a live Material Usage consumer" : "has no runtime/LOD/topology consumer; canonical default precedes hash, weld and simplification"}`
      });
    }
  let logicalBytes = null;
  try {
    const receipt = JSON.parse(await readFile(join(directory, "compiler-release.json")));
    if (
      receipt.root.releaseId === root.releaseId &&
      Number.isSafeInteger(receipt.logicalBytes) &&
      receipt.logicalBytes >= rows.reduce((sum, row) => sum + row.bytes, 0)
    )
      logicalBytes = receipt.logicalBytes;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return {
    schema: "eengine-asset-size-report-v1",
    profile: "Exact release / actual immutable closure",
    TOTAL: { ...total, physicalBytes, files: files.size + 1 },
    source: { triangles: scene.sourceTriangles, sourcePlacements: scene.sourcePlacements },
    geometry,
    query,
    image,
    material: {
      instances: material.instances.length,
      uniqueDefinitions: material.definitions.length,
      parameterBlocks: material.parameters.length,
      bindingTables: material.bindings.length,
      samplers: material.samplers.length,
      transforms: material.transforms.length,
      bytes: total.material
    },
    instance: {
      count: scene.placements,
      sourcePlacements: scene.sourcePlacements,
      models: scene.models.length,
      encodedBytes: kinds.instance?.bytes ?? 0,
      cellCount: scene.cellCount,
      cellDirectoryPages: scene.cellPages.length
    },
    cas: {
      implemented: true,
      physicalReleaseUniqueBlobBytes: rows.reduce((sum, row) => sum + row.bytes, 0),
      logicalBytes,
      dedupSavings:
        logicalBytes === null ? null : logicalBytes - rows.reduce((sum, row) => sum + row.bytes, 0),
      note: "Logical counters are matched compiler receipt evidence, not inferred network traffic; absent on a release-only copy"
    },
    pack: {
      shards: [...files.values()].filter((file) => file.kind === "shard").length,
      directoryBytes: total.metadata,
      paddingBytes: 0,
      bootstrapBytes: rows.every((row) => row.priority !== undefined)
        ? rootBytes +
          [...files]
            .filter(([uri]) => uri.startsWith("locators/"))
            .reduce((sum, [, file]) => sum + file.bytes, 0) +
          rows.filter((row) => row.priority === 0).reduce((sum, row) => sum + row.bytes, 0)
        : null,
      requestedBytes: null,
      overfetchBytes: null
    },
    build: { producerEvidence },
    runtime: { cpuPeakBytes: null, vramPeakBytes: null, moduleBytes: null },
    remarks: [
      ...remarks,
      {
        object: "release",
        action: "global-package",
        decision: "retained",
        evidence: "measured",
        reason:
          "Only immutable runtime closure is published; source, receipts, search candidates and compiler intermediates are build artifacts"
      }
    ],
    files: [
      { uri: "release.json", bytes: rootBytes, sha256: null, kind: "metadata" },
      ...[...files].map(([uri, record]) => ({
        uri,
        bytes: record.bytes,
        sha256: record.sha256,
        kind: record.kind
      }))
    ]
  };
}

export async function readBlob(directory, rows, id, maxBytes = 8 * 1024 ** 2) {
  const row = rows.find((row) => row.id === id);
  if (!row || row.bytes > maxBytes) throw new Error("Metadata blob missing/too large");
  const file = await open(join(directory, row.uri), "r");
  try {
    const bytes = Buffer.alloc(row.bytes);
    if ((await file.read(bytes, 0, bytes.length, Number(BigInt(row.offset)))).bytesRead !== bytes.length)
      throw new Error("Short release read");
    return bytes;
  } finally {
    await file.close();
  }
}
